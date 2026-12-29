"""
radiology module router - issue #203: order receive + scheduling;
radiologist draft + sign-off.
"""
import logging
import asyncio
import hashlib
import io
import uuid
from datetime import UTC, datetime
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, require_roles
from app.common.accession import RADIOLOGY, allocate_accession_number
from app.common.enums import ScanStatus
from app.common.patient_brief import patient_briefs
from app.common.db import get_db
from app.diagnostics.service import resolve_processing
from app.common.idempotency import check_idempotency, hash_request_body, record_idempotent_response
from app.files.minio_client import ensure_bucket, get_minio_client
from app.files.scanner import require_clean
from app.files.service import INFECTED_FILE, MAX_FILE_SIZE_BYTES, sniff_content_type
from app.orders.models import Order
from app.orders.progress import close_order_if_fulfilled
from app.orders.worklist_order import urgent_first
from app.radiology.fhir import build_diagnostic_report_bundle
from app.radiology.models import RadiologyAttachment, RadiologyOrderItem, RadiologyReport
from app.radiology.schemas import (
    CancelScanRequest,
    PacsMetadataUpdate,
    RadiologyAttachmentListOut,
    RadiologyAttachmentOut,
    RadiologyOrderItemCreate,
    RadiologyOrderItemListOut,
    RadiologyOrderItemOut,
    RadiologyReportAmend,
    RadiologyReportCreate,
    RadiologyReportHistoryOut,
    RadiologyReportOut,
    RadiologyReportSignOff,
    RescheduleRequest,
    ScanCompletionRequest,
    ScheduleRequest,
)

ALLOWED_RADIOLOGY_MIMES = frozenset({
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf",
    "application/dicom",
})
ATTACHMENT_BUCKET = "radiology-attachments"

log = logging.getLogger("healthdoc.radiology")

router = APIRouter(prefix="/radiology", tags=["radiology"])


# Module-liveness stub. Gated on `admin` for the same reason ot/, outbox/,
# blood_bank/, registration/ and security_audit/ already are: an
# unauthenticated endpoint on a health system is a finding regardless of
# payload, and the response still discloses which modules exist — useful
# reconnaissance, useless to a legitimate caller.
#
# Fourteen of these were still public after the WASA M4 pass closed five of
# them, so `make contract`-style module enumeration remained available to
# anyone who could reach the host. Nothing consumes them: no frontend call, no
# e2e script, no compose healthcheck (those probe Mongo and Redis directly),
# no Grafana panel.
@router.get("/ping", dependencies=[Depends(require_roles("admin"))])
async def ping() -> dict:
    return {"module": "radiology", "status": "stub"}


async def _scoped_item(
    db: AsyncSession, item_id: uuid.UUID, caller_facility_id
) -> RadiologyOrderItem:
    """One radiology order item, or 404 — including when it belongs elsewhere.

    `radiology_order_items` has no `facility_id` of its own. It reaches one only
    through `order_id -> orders.facility_id`, and before this every handler in
    the module fetched by id with `db.get()` and compared nothing: scheduling,
    scan-complete, drafting a report, signing one off, and the FHIR bundle.

    The audit trail made it worse rather than better. `_write_audit_log` stamps
    `facility_id=current_db_user.facility_id`, so a cross-facility write
    recorded itself against the *caller's* facility — the row that should have
    exposed the act instead filed it under the wrong hospital.

    404 rather than 403: 403 confirms the id exists, which is enough to
    enumerate another facility's scans by accession.
    """
    from app.orders.models import Order

    item = (
        await db.execute(
            select(RadiologyOrderItem)
            .join(Order, Order.id == RadiologyOrderItem.order_id)
            .where(
                RadiologyOrderItem.id == item_id,
                Order.facility_id == caller_facility_id,
            )
        )
    ).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="Radiology order item not found")
    return item


@router.post("/order-items", response_model=RadiologyOrderItemOut, status_code=201)
async def create_radiology_order_item(
    current_db_user: CurrentDbUser,
    payload: RadiologyOrderItemCreate,
    order_id: uuid.UUID = Query(...),
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("doctor", "radiology_tech")),
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,

):
    try:
        from app.orders.models import Order
    except ImportError:
        Order = None

    if Order is not None:
        order = await db.get(Order, order_id)
        # The facility comparison was missing: an order at another hospital
        # would accept a new scan item, and the accession number below is
        # allocated from *our* counter, so their scan would carry our sequence.
        if order is None or order.facility_id != current_db_user.facility_id:
            raise HTTPException(status_code=404, detail="Order not found")
        if order.order_type != "radiology":
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "order_type_mismatch",
                    "message": "A radiology item requires order_type=radiology",
                },
            )

    endpoint = f"POST /radiology/order-items?order_id={order_id}"
    if idempotency_key:
        cached = await check_idempotency(
            db,
            idempotency_key,
            endpoint,
            hash_request_body(payload),
            current_db_user.id,
        )
        if cached is not None:
            return RadiologyOrderItemOut.model_validate(cached.response_body)

    # One allocation, no retry loop — accession_counters (0020a) is atomic.
    # The old `except IntegrityError: await db.rollback()` rolled back the
    # whole session, not just the failed INSERT.
    accession_number = await allocate_accession_number(
        db, prefix=RADIOLOGY, facility_id=current_db_user.facility_id
    )
    site = await resolve_processing(
        db, current_db_user.facility_id, category="radiology", code=payload.test_code, name=payload.scan_type,
    )
    item = RadiologyOrderItem(
        order_id=order_id,
        accession_number=accession_number,
        modality=payload.modality,
        scan_type=payload.scan_type,
        machine_id=payload.machine_id,
        clinical_indication=payload.clinical_indication,
        contrast_used=payload.contrast_used,
        status="placed",
        processing=site.processing,
        partner_lab=site.partner_lab,
        created_by=current_db_user.id,
    )
    db.add(item)
    await db.flush()
    await _write_audit_log(db, table_name="radiology_order_items", row_id=item.id,
                            action="create", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.refresh(item)
    response = RadiologyOrderItemOut.model_validate(item)
    if idempotency_key:
        await record_idempotent_response(
            db,
            idempotency_key,
            endpoint,
            201,
            response.model_dump(mode="json"),
            current_db_user.id,
        )
    return response



async def _registered_machine(db: AsyncSession, facility_id: uuid.UUID, machine: str) -> str:
    """The equipment-register name for a typed or chosen machine.

    Free text let "xr-01" and "XR-01" be saved as two machines (QA 12 Oct
    2026). When the facility keeps imaging equipment in its register, a booking
    must name one of those machines, matched on name or asset tag without case,
    and a machine that is down or in maintenance cannot be booked. A facility
    with no imaging equipment registered keeps free text, upper-cased, rather
    than being locked out of booking.
    """
    from app.equipment.models import Equipment

    wanted = " ".join(machine.split())
    rows = (await db.execute(
        select(Equipment).where(Equipment.facility_id == facility_id, Equipment.category == "imaging",
                                Equipment.status != "retired")
    )).scalars().all()
    if not rows:
        return wanted.upper()
    for row in rows:
        if wanted.casefold() in {row.name.casefold(), (row.asset_tag or "").casefold()}:
            if row.status in ("down", "maintenance"):
                raise HTTPException(409, {"code": "machine_unavailable",
                                          "message": f"{row.name} is {row.status}. Choose a working machine."})
            return row.name
    raise HTTPException(422, {"code": "machine_not_registered",
                              "message": "Choose a machine from the equipment register."})

@router.put("/order-items/{item_id}/schedule", response_model=RadiologyOrderItemOut)
async def schedule_scan(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: ScheduleRequest,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("radiology_tech", "admin")),
):
    """Book a scan onto a machine and a time — the step that was missing.

    `ScheduleRequest` existed as a schema and was imported by this module, but
    no route ever used it. Items are created `placed`; `mark_scan_complete`
    below refuses anything that is not `scheduled`; and nothing in the
    application set that status. So **no radiology scan could ever be marked
    complete**, and the workflow stopped at its first step.

    Same shape as billing's draft -> issued gap: a status transition the schema
    anticipates, with no code to perform it.

    Only from `placed`. Re-scheduling an already-scheduled scan is a legitimate
    thing to want, but it is a different operation — it has to say what happened
    to the original slot — and inventing it silently here would be guessing.
    """
    item = await _scoped_item(db, item_id, current_db_user.facility_id)

    if item.status != "placed":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "not_schedulable",
                "message": (
                    f"Item is '{item.status}'. Only a placed scan can be scheduled."
                ),
            },
        )

    if payload.scheduled_at < datetime.now(UTC):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "scheduled_in_the_past",
                "message": "A scan cannot be booked into the past.",
            },
        )

    item.scheduled_at = payload.scheduled_at
    item.machine_id = await _registered_machine(db, current_db_user.facility_id, payload.machine_id)
    item.status = "scheduled"

    await _write_audit_log(db, table_name="radiology_order_items", row_id=item.id,
                            action="update", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(item)
    return item


@router.put("/order-items/{item_id}/reschedule", response_model=RadiologyOrderItemOut)
async def reschedule_scan(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: RescheduleRequest,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("radiology_tech", "admin")),
):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    if item.status != "scheduled":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "not_reschedulable",
                "message": "Only a scheduled, unperformed scan can be rescheduled.",
            },
        )
    if payload.scheduled_at < datetime.now(UTC):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "scheduled_in_the_past",
                "message": "A scan cannot be booked into the past.",
            },
        )

    previous = {
        "scheduled_at": item.scheduled_at.isoformat() if item.scheduled_at else None,
        "machine_id": item.machine_id,
        "status": item.status,
    }
    item.scheduled_at = payload.scheduled_at
    item.machine_id = await _registered_machine(db, current_db_user.facility_id, payload.machine_id)
    await _write_audit_log(
        db,
        table_name="radiology_order_items",
        row_id=item.id,
        action="reschedule",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
        old_value=previous,
        new_value={
            "scheduled_at": item.scheduled_at.isoformat(),
            "machine_id": item.machine_id,
            "status": item.status,
        },
        reason=payload.reason.strip(),
    )
    await db.flush()
    await db.refresh(item)
    return item


@router.put("/order-items/{item_id}/cancel", response_model=RadiologyOrderItemOut)
async def cancel_scan(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: CancelScanRequest,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("radiology_tech", "admin")),
):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    if item.status not in {"placed", "scheduled"}:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "not_cancellable",
                "message": "A scan cannot be cancelled after imaging has started.",
            },
        )

    previous_status = item.status
    item.status = "cancelled"
    await _write_audit_log(
        db,
        table_name="radiology_order_items",
        row_id=item.id,
        action="cancel",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
        old_value={"status": previous_status},
        new_value={"status": "cancelled"},
        reason=payload.reason.strip(),
    )
    await db.flush()
    await close_order_if_fulfilled(db, item.order_id, actor_id=current_db_user.id)
    await db.refresh(item)
    return item


@router.put("/order-items/{item_id}/scan-complete", response_model=RadiologyOrderItemOut)
async def mark_scan_complete(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: ScanCompletionRequest,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("radiology_tech")),

):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    if item.status != "scheduled":
        raise HTTPException(status_code=409, detail="Item must be scheduled before marking scan complete")

    item.scan_completed_at = payload.completed_at or datetime.now(UTC)
    if payload.contrast_used is not None:
        item.contrast_used = payload.contrast_used
    if payload.radiation_dose is not None:
        item.radiation_dose = payload.radiation_dose.strip() or None
    if payload.pacs_study_uid is not None:
        item.pacs_study_uid = payload.pacs_study_uid.strip() or None
    item.status = "scanned"

    await _write_audit_log(db, table_name="radiology_order_items", row_id=item.id,
                            action="update", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(item)
    return item


@router.patch("/order-items/{item_id}/pacs", response_model=RadiologyOrderItemOut)
async def update_scan_pacs_metadata(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: PacsMetadataUpdate,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("radiology_tech", "doctor")),
):
    """Allow radiology technicians or doctors to record/update PACS Study UID and
    acquisition metadata before final sign-off."""
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    if item.status in ("released", "cancelled"):
        raise HTTPException(
            status_code=409,
            detail="Cannot modify PACS metadata after report is released or scan is cancelled",
        )
    if payload.pacs_study_uid is not None:
        item.pacs_study_uid = payload.pacs_study_uid.strip() or None
    if payload.contrast_used is not None:
        item.contrast_used = payload.contrast_used
    if payload.radiation_dose is not None:
        item.radiation_dose = payload.radiation_dose.strip() or None
    await _write_audit_log(
        db,
        table_name="radiology_order_items",
        row_id=item.id,
        action="update",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
    )
    await db.flush()
    await db.refresh(item)
    return item


@router.get("/order-items", response_model=RadiologyOrderItemListOut)
async def list_radiology_order_items(
    current_db_user: CurrentDbUser,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    status: str | None = None,
    db: AsyncSession = Depends(get_db),
    # Was `get_current_user` with no role dependency, so any authenticated
    # account of any role could page the worklist.
    current_user=Depends(require_roles("doctor", "radiology_tech", "hod", "admin")),
):
    from app.orders.models import Order

    stage_rows = (
        await db.execute(
            select(RadiologyOrderItem.status, func.count())
            .join(Order, Order.id == RadiologyOrderItem.order_id)
            .where(Order.facility_id == current_db_user.facility_id)
            .group_by(RadiologyOrderItem.status)
        )
    ).all()
    stage_counts = {st: int(cnt) for st, cnt in stage_rows}

    query = (
        select(RadiologyOrderItem, Order.patient_id, Order.priority)
        .join(Order, Order.id == RadiologyOrderItem.order_id)
        .where(Order.facility_id == current_db_user.facility_id)
    )
    if status:
        query = query.where(RadiologyOrderItem.status == status)

    total = (await db.execute(select(func.count()).select_from(query.subquery()))).scalar()
    result = await db.execute(
        query.order_by(*urgent_first(RadiologyOrderItem))
        .offset((page - 1) * page_size).limit(page_size)
    )
    rows = result.all()
    briefs = await patient_briefs(db, (pid for _, pid, _ in rows), current_db_user.facility_id)
    items = []
    for item, pid, priority in rows:
        out = RadiologyOrderItemOut.model_validate(item).model_copy(update={"priority": priority})
        if pid in briefs:
            out = out.model_copy(update=briefs[pid].model_dump())
        items.append(out)
    return RadiologyOrderItemListOut(
        items=items, page=page, page_size=page_size, total=total, stage_counts=stage_counts
    )


@router.get("/order-items/{item_id}/reports", response_model=RadiologyReportHistoryOut)
async def list_radiology_reports(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("doctor", "radiology_tech", "hod", "admin")),
):
    """Every version of the report for this scan, newest first.

    This did not exist. A radiologist could draft a report (POST) and sign it
    off (PUT), but nothing could read one back: the ordering doctor's only route
    to the findings was the FHIR bundle, which returns just the current version
    inside a DiagnosticReport document. Pathology has carried the equivalent
    (`/results/history`) since #218 — the asymmetry was an oversight, not a
    decision.

    Version history rather than the current row alone, for the same reason
    pathology keeps it: a preliminary read that was revised on final is what a
    treating doctor needs to see, and `is_current` cannot show that it changed.

    Empty list, not 404, when the scan exists but has no report yet — "not
    reported" is a legitimate state of a real order, distinct from "no such
    order".
    """
    await _scoped_item(db, item_id, current_db_user.facility_id)

    rows = (
        await db.execute(
            select(RadiologyReport)
            .where(RadiologyReport.radiology_order_item_id == item_id)
            .order_by(RadiologyReport.version.desc())
        )
    ).scalars().all()

    return RadiologyReportHistoryOut(
        items=[RadiologyReportOut.model_validate(r) for r in rows]
    )


async def _raise_radiology_critical_alert(
    db: AsyncSession,
    item: RadiologyOrderItem,
    report: RadiologyReport,
    facility_id: uuid.UUID,
) -> None:
    from app.opd.models import Encounter
    from app.pathology.models import CriticalAlert

    order = await db.get(Order, item.order_id)
    if order is None or order.patient_id is None:
        return
    visit_id: uuid.UUID | None = None
    if order.encounter_id is not None:
        encounter = await db.get(Encounter, order.encounter_id)
        if encounter is not None:
            visit_id = encounter.visit_id
    alert = CriticalAlert(
        id=uuid.uuid4(),
        facility_id=facility_id,
        patient_id=order.patient_id,
        visit_id=visit_id,
        order_id=order.id,
        test_code=item.modality.upper()[:20],
        analyte_code="RAD_CRITICAL",
        analyte_name=f"{item.scan_type} — {report.impression[:100]}",
        value=1.0,
        unit="critical_finding",
        severity="critical",
        status="unacknowledged",
    )
    db.add(alert)
    await db.flush()


@router.post("/order-items/{item_id}/reports", response_model=RadiologyReportOut, status_code=201)
async def draft_radiology_report(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: RadiologyReportCreate,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("doctor")),

):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    if item.status == "cancelled":
        raise HTTPException(status_code=409, detail="Cannot report a cancelled scan")
    if item.status == "released":
        raise HTTPException(status_code=409, detail="Report is already finalized. Use amend to add an addendum.")

    existing = (
        await db.execute(
            select(RadiologyReport).where(
                RadiologyReport.radiology_order_item_id == item_id,
                RadiologyReport.is_current.is_(True),
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status_code=409,
            detail="A report already exists for this scan. Sign off or amend the current report.",
        )

    if payload.pacs_study_uid:
        item.pacs_study_uid = payload.pacs_study_uid
    if payload.is_critical:
        item.is_critical_finding = True

    report = RadiologyReport(
        id=uuid.uuid4(),
        radiology_order_item_id=item_id,
        version=1,
        is_current=True,
        findings=payload.findings,
        impression=payload.impression,
        is_critical=payload.is_critical,
        status="preliminary",
        created_by=current_db_user.id,
    )
    db.add(report)
    item.status = "reporting"

    if payload.is_critical:
        await _raise_radiology_critical_alert(db, item, report, current_db_user.facility_id)

    await _write_audit_log(db, table_name="radiology_reports", row_id=report.id,
                            action="create", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(report)
    return report


@router.put("/order-items/{item_id}/reports/sign-off", response_model=RadiologyReportOut)
async def sign_off_radiology_report(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: RadiologyReportSignOff,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("doctor")),

):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)

    current = (await db.execute(
        select(RadiologyReport)
        .where(RadiologyReport.radiology_order_item_id == item_id, RadiologyReport.is_current.is_(True))
    )).scalar_one_or_none()

    if current is None:
        raise HTTPException(status_code=404, detail="No report found for this item")
    if current.status != "preliminary":
        raise HTTPException(
            status_code=409,
            detail="Only a preliminary report can be signed off. Use amend to record an addendum.",
        )

    is_critical = payload.is_critical if payload.is_critical is not None else bool(current.is_critical)
    current.is_current = False
    await db.flush()

    new_report = RadiologyReport(
        id=uuid.uuid4(),
        radiology_order_item_id=item_id,
        version=current.version + 1,
        is_current=True,
        findings=payload.findings if payload.findings is not None else current.findings,
        impression=payload.impression if payload.impression is not None else current.impression,
        is_critical=is_critical,
        status="final",
        created_by=current_db_user.id,
    )
    db.add(new_report)

    item.status = "released"
    if is_critical:
        item.is_critical_finding = True
        if not current.is_critical:
            await _raise_radiology_critical_alert(db, item, new_report, current_db_user.facility_id)

    # A hospital with one radiologist has the same doctor write and sign, so that is
    # allowed; the trail says who drafted what this doctor signed.
    await _write_audit_log(db, table_name="radiology_reports", row_id=new_report.id,
                            action="create", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id,
                            new_value={"version": new_report.version, "status": "final",
                                       "drafted_by": str(current.created_by)})
    await db.flush()
    await close_order_if_fulfilled(db, item.order_id, actor_id=current_db_user.id)
    await db.refresh(new_report)

    from app.integrations.abdm.hip.publisher import publish_order_document

    await publish_order_document(db, kind="radiology-report", source_id=new_report.id,
                                 order_id=item.order_id, actor_id=current_db_user.id)
    tat_delta = new_report.created_at - (item.scan_completed_at or item.created_at)
    report_out = RadiologyReportOut.model_validate(new_report)
    report_out.tat_minutes = int(tat_delta.total_seconds() // 60)
    return report_out


@router.put("/order-items/{item_id}/reports/amend", response_model=RadiologyReportOut)
async def amend_radiology_report(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: RadiologyReportAmend,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("doctor")),
):
    """Record a formal versioned addendum/amendment to a signed-off radiology report."""
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    current = (
        await db.execute(
            select(RadiologyReport).where(
                RadiologyReport.radiology_order_item_id == item_id,
                RadiologyReport.is_current.is_(True),
            )
        )
    ).scalar_one_or_none()
    if current is None:
        raise HTTPException(status_code=404, detail="No report found for this item")
    if current.status not in ("final", "corrected"):
        raise HTTPException(
            status_code=409,
            detail="Only a finalized report can be amended.",
        )

    is_critical = payload.is_critical if payload.is_critical is not None else bool(current.is_critical)
    current.is_current = False
    await db.flush()

    amended = RadiologyReport(
        id=uuid.uuid4(),
        radiology_order_item_id=item_id,
        version=current.version + 1,
        is_current=True,
        findings=payload.findings if payload.findings is not None else current.findings,
        impression=payload.impression if payload.impression is not None else current.impression,
        is_critical=is_critical,
        status="corrected",
        created_by=current_db_user.id,
    )
    db.add(amended)
    if is_critical:
        item.is_critical_finding = True
        if not current.is_critical:
            await _raise_radiology_critical_alert(db, item, amended, current_db_user.facility_id)

    await _write_audit_log(
        db,
        table_name="radiology_reports",
        row_id=amended.id,
        action="amend",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
        old_value={"version": current.version, "status": current.status},
        new_value={"version": amended.version, "status": "corrected", "is_critical": is_critical},
        reason=payload.amendment_reason,
    )
    await db.flush()
    await db.refresh(amended)
    from app.integrations.abdm.hip.publisher import publish_order_document

    await publish_order_document(
        db,
        kind="radiology-report",
        source_id=amended.id,
        order_id=item.order_id,
        actor_id=current_db_user.id,
    )
    return RadiologyReportOut.model_validate(amended)


@router.get(
    "/mis/summary",
    dependencies=[Depends(require_roles("doctor", "radiology_tech", "hod", "admin"))],
)
async def radiology_mis_summary(
    current_db_user: CurrentDbUser,
    date_from: datetime = Query(...),
    date_to: datetime = Query(...),
    db: AsyncSession = Depends(get_db),
) -> dict:
    from statistics import mean, median

    items = list(
        (
            await db.execute(
                select(RadiologyOrderItem)
                .join(Order, Order.id == RadiologyOrderItem.order_id)
                .where(
                    Order.facility_id == current_db_user.facility_id,
                    RadiologyOrderItem.created_at >= date_from,
                    RadiologyOrderItem.created_at <= date_to,
                )
            )
        )
        .scalars()
        .all()
    )
    by_status: dict[str, int] = {}
    by_modality: dict[str, int] = {}
    for it in items:
        by_status[it.status] = by_status.get(it.status, 0) + 1
        by_modality[it.modality] = by_modality.get(it.modality, 0) + 1

    reports = (
        await db.execute(
            select(RadiologyReport, RadiologyOrderItem)
            .join(RadiologyOrderItem, RadiologyOrderItem.id == RadiologyReport.radiology_order_item_id)
            .join(Order, Order.id == RadiologyOrderItem.order_id)
            .where(
                Order.facility_id == current_db_user.facility_id,
                RadiologyReport.is_current.is_(True),
                RadiologyReport.status.in_(("final", "corrected")),
                RadiologyReport.created_at >= date_from,
                RadiologyReport.created_at <= date_to,
            )
        )
    ).all()

    tat_by_mod: dict[str, list[float]] = {}
    critical_count = 0
    for rep, it in reports:
        base = it.scan_completed_at or it.created_at
        mins = max(0.0, (rep.created_at - base).total_seconds() / 60.0)
        tat_by_mod.setdefault(it.modality, []).append(mins)
        if rep.is_critical or it.is_critical_finding:
            critical_count += 1

    return {
        "date_from": date_from.isoformat(),
        "date_to": date_to.isoformat(),
        "total_orders": len(items),
        "total_reports": len(reports),
        "critical_findings": critical_count,
        "by_status": by_status,
        "by_modality": by_modality,
        "tat_by_modality": [
            {
                "modality": mod,
                "count": len(vals),
                "avg_tat_minutes": round(mean(vals), 1),
                "median_tat_minutes": round(median(vals), 1),
            }
            for mod, vals in sorted(tat_by_mod.items())
        ],
    }


@router.get("/order-items/{item_id}/fhir-bundle")
async def get_fhir_bundle(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    # No role dependency and no facility scope, on an endpoint that returns a
    # FHIR DiagnosticReport: patient demographics, findings and impression in
    # one document. Any authenticated account of any role, by item id.
    current_user=Depends(require_roles("doctor", "radiology_tech", "admin")),
):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)

    current_report = (await db.execute(
        select(RadiologyReport)
        .where(RadiologyReport.radiology_order_item_id == item_id, RadiologyReport.is_current.is_(True))
    )).scalar_one_or_none()

    if current_report is None:
        raise HTTPException(status_code=409, detail="No report exists for this item yet")

    try:
        from app.orders.models import Order
    except ImportError:
        Order = None

    patient_id = None
    if Order is not None:
        order = await db.get(Order, item.order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Underlying order not found")
        patient_id = order.patient_id

    bundle = build_diagnostic_report_bundle(
        order_item=item,
        report=current_report,
        patient_id=patient_id,
    )
    return bundle


async def _write_audit_log(db: AsyncSession, *, table_name: str, row_id: uuid.UUID,
                            action: str, actor_id: uuid.UUID,
                            facility_id: uuid.UUID,
                            old_value: dict | None = None,
                            new_value: dict | None = None,
                            reason: str | None = None) -> None:
    """Manual audit write, delegating to app.audit.service.

    Was a stub raising under AUDIT_LOG_ENFORCED, on the grounds that
    "app/audit is owned by a teammate's module, not yet landed". It landed
    in 0003 some time ago.

    The MANUAL path rather than listeners.py's automatic one, deliberately:
    auto-audit needs __audit_facility_id_field__ naming a column on the
    model that supplies audit_logs.facility_id, which is NOT NULL. Neither
    lab_order_items nor radiology_order_items has a facility_id column —
    they reach a facility only through orders -> encounters -> visits. So
    the caller passes it from the authenticated user instead.

    Does not commit: get_db() commits once at the end of the request, which
    is what keeps the audit row and the mutation it describes in the same
    transaction.
    """
    await write_audit_log(
        db,
        facility_id=facility_id,
        action=action,
        resource_type=table_name,
        resource_id=row_id,
        user_id=actor_id,
        old_value=old_value,
        new_value=new_value,
        reason=reason,
    )


# ---------------- HD-23: PACS & MULTI-FILE DICOM / ATTACHMENTS ----------------


@router.post(
    "/orders/{order_id}/attachments",
    response_model=RadiologyAttachmentOut,
    dependencies=[Depends(require_roles("doctor", "radiology_tech", "admin"))],
)
async def upload_order_attachment(
    current_db_user: CurrentDbUser,
    order_id: uuid.UUID,
    file: UploadFile = File(...),
    radiology_order_item_id: uuid.UUID | None = None,
    db: AsyncSession = Depends(get_db),
):
    order = await db.get(Order, order_id)
    if order is None or order.facility_id != current_db_user.facility_id:
        raise HTTPException(status_code=404, detail="Order not found in current facility")

    if radiology_order_item_id is not None:
        item = await db.get(RadiologyOrderItem, radiology_order_item_id)
        if item is None or item.order_id != order.id:
            raise HTTPException(404, "Radiology item not found for this order")
    data = await file.read(MAX_FILE_SIZE_BYTES + 1)
    if not data:
        raise HTTPException(status_code=422, detail="Empty file")
    if len(data) > MAX_FILE_SIZE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"This file is too large. The limit is {MAX_FILE_SIZE_BYTES // (1024 * 1024)} MB.",
        )

    # The bytes decide. The browser's own label and the file name were accepted
    # here before, so a web page named scan.dcm was stored as an image.
    mime_type = sniff_content_type(data)
    if mime_type is None and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        mime_type = "image/webp"
    if mime_type not in ALLOWED_RADIOLOGY_MIMES:
        raise HTTPException(
            status_code=415,
            detail="This file type can't be attached. Choose a JPEG, PNG, WebP, PDF or DICOM (.dcm) file.",
        )
    scan_status = await require_clean(
        data, facility_id=current_db_user.facility_id, user_id=current_db_user.id
    )
    checksum = hashlib.sha256(data).hexdigest()

    file_id = uuid.uuid4()
    # The name stays in its own column: here the sender would choose the path.
    file_key = f"{order.facility_id}/{order.id}/{file_id}"
    bucket = ATTACHMENT_BUCKET

    client = get_minio_client()
    try:
        await asyncio.to_thread(ensure_bucket, bucket)
        await asyncio.to_thread(
            client.put_object,
            bucket,
            file_key,
            io.BytesIO(data),
            len(data),
            content_type=mime_type,
        )
    except Exception as e:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to save file to object storage: {e}",
        )

    attachment = RadiologyAttachment(
        id=file_id,
        facility_id=order.facility_id,
        order_id=order.id,
        patient_id=order.patient_id,
        radiology_order_item_id=radiology_order_item_id,
        file_key=file_key,
        file_name=file.filename or f"attachment_{file_id}",
        mime_type=mime_type,
        file_size_bytes=len(data),
        checksum_sha256=checksum,
        scan_status=scan_status.value,
        uploaded_by=current_db_user.id,
    )
    db.add(attachment)

    await _write_audit_log(
        db,
        table_name="radiology_attachments",
        row_id=attachment.id,
        action="upload",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
        new_value={
            "file_name": attachment.file_name,
            "mime_type": attachment.mime_type,
            "size_bytes": attachment.file_size_bytes,
            "checksum": attachment.checksum_sha256,
        },
    )
    await db.flush()
    await db.refresh(attachment)
    return attachment


@router.get(
    "/orders/{order_id}/attachments",
    response_model=RadiologyAttachmentListOut,
    dependencies=[Depends(require_roles("doctor", "radiology_tech", "admin"))],
)
async def list_order_attachments(
    current_db_user: CurrentDbUser,
    order_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    order = await db.get(Order, order_id)
    if order is None or order.facility_id != current_db_user.facility_id:
        raise HTTPException(status_code=404, detail="Order not found in current facility")

    stmt = (
        select(RadiologyAttachment)
        .where(
            RadiologyAttachment.order_id == order_id,
            RadiologyAttachment.facility_id == current_db_user.facility_id,
        )
        .order_by(RadiologyAttachment.uploaded_at.desc())
    )
    res = await db.execute(stmt)
    items = list(res.scalars().all())
    return RadiologyAttachmentListOut(
        items=[RadiologyAttachmentOut.model_validate(x) for x in items],
        total=len(items),
    )


@router.get(
    "/order-items/{item_id}/attachments",
    response_model=RadiologyAttachmentListOut,
    dependencies=[Depends(require_roles("doctor", "radiology_tech", "admin"))],
)
async def list_item_attachments(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    item = await _scoped_item(db, item_id, current_db_user.facility_id)
    stmt = (
        select(RadiologyAttachment)
        .where(
            RadiologyAttachment.facility_id == current_db_user.facility_id,
            (RadiologyAttachment.radiology_order_item_id == item_id)
            | (
                RadiologyAttachment.radiology_order_item_id.is_(None)
                & (RadiologyAttachment.order_id == item.order_id)
            ),
        )
        .order_by(RadiologyAttachment.uploaded_at.desc())
    )
    res = await db.execute(stmt)
    items = list(res.scalars().all())
    return RadiologyAttachmentListOut(
        items=[RadiologyAttachmentOut.model_validate(x) for x in items],
        total=len(items),
    )


@router.get(
    "/attachments/{attachment_id}/download",
    dependencies=[Depends(require_roles("doctor", "radiology_tech", "admin"))],
)
async def download_attachment(
    current_db_user: CurrentDbUser,
    attachment_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    stmt = select(RadiologyAttachment).where(
        RadiologyAttachment.id == attachment_id,
        RadiologyAttachment.facility_id == current_db_user.facility_id,
    )
    attachment = (await db.execute(stmt)).scalar_one_or_none()
    if attachment is None:
        raise HTTPException(status_code=404, detail="Attachment not found")
    if attachment.scan_status == ScanStatus.INFECTED.value:
        raise HTTPException(409, INFECTED_FILE)

    client = get_minio_client()
    bucket = ATTACHMENT_BUCKET

    try:
        response = await asyncio.to_thread(client.get_object, bucket, attachment.file_key)
        data = response.read()
        response.close()
        response.release_conn()
    except Exception as exc:
        # The storage client's message names the bucket, key and internal host.
        log.exception("radiology attachment %s could not be read", attachment.id)
        raise HTTPException(status_code=502, detail="The file could not be read from storage") from exc

    return StreamingResponse(
        io.BytesIO(data),
        media_type=attachment.mime_type,
        headers={
            # Percent-encoded: a header cannot carry a Hindi file name as it is,
            # and such a download answered 500.
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(attachment.file_name)}",
            "X-Content-Type-Options": "nosniff",
            "Content-Length": str(len(data)),
        },
    )
