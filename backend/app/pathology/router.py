"""
pathology module router - issue #166 (order receive + sample collection),
#184 (result entry + dual-verify), #185 (critical value SSE alert),
#186 (TAT calculation on release), #231 (lab MIS summary).

Prefix is /pathology (module-scoped). Response wrapping (envelope) and
pagination follow Master Schema Section 4 - this router returns plain
Pydantic models; the envelope middleware wraps them.

NOTE: project uses async SQLAlchemy (AsyncSession) - every DB call is awaited.

Critical flags come only from approved analyte rows. The placeholder
haemoglobin 7–20 range has been removed and is not replaced with another
guess. A test with no catalogue row is stored without a critical alert.

RESOLVED since this module was written (all three were "blocked on someone
else's work" and that work has landed):
- _write_audit_log was a stub waiting on app/audit; 0003 merged, so it now
  delegates to app.audit.service.write_audit_log.
- Accession numbers used COUNT(*)+1, deferred because a counters table
  needed a migration this branch couldn't chain. accession_counters (0020a)
  exists; see app/common/accession.py.
- orders/departments/users FKs are real in 0010 — those tables all exist.
"""
import asyncio
import json
import uuid
from datetime import UTC, datetime
from statistics import mean, median
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import HTMLResponse
from html import escape as html_escape
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import write_audit_log
from app.auth.deps import AuthUser, CurrentDbUser, get_current_db_user, require_roles
from app.common.accession import LAB, allocate_accession_number
from app.common.patient_brief import patient_briefs
from app.common.db import SessionLocal, get_db
from app.common.search import escape_like
from app.common.shared_catalogue import require_sole_facility
from app.common.sse import (
    HEARTBEAT_FRAME, HEARTBEAT_SECONDS, LiveStream, counted_stream, refuse_too_many_streams,
)
from app.diagnostics.service import resolve_processing
from app.common.idempotency import (
    RequiredIdempotencyKey,
    check_idempotency,
    hash_request_body,
    record_idempotent_response,
)
from app.orders.models import Order
from app.orders.progress import close_order_if_fulfilled
from app.orders.worklist_order import urgent_first
from app.patients.models import Patient
from app.pathology.models import CriticalAlert, LabAnalyte, LabOrderItem, LabResult, LabSpecimenEvent
from app.users.models import User
from app.pathology import corrections
from app.pathology.analyte_service import evaluate_result_analytes, get_analytes_for_test
from app.pathology.result_rows import result_rows
from app.pathology.test_codes import derive_test_code, resolve_test_code
from app.pathology.schemas import (
    CriticalAlertAcknowledgeRequest,
    CriticalAlertListOut,
    CriticalAlertOut,
    LabAnalyteCreate,
    LabAnalyteListOut,
    LabAnalyteOut,
    LabAnalyteUpdate,
    LabCorrectionListOut,
    LabCorrectionOut,
    LabCorrectionReject,
    LabMISSummaryOut,
    LabOrderItemCreate,
    LabOrderItemListOut,
    LabOrderItemOut,
    LabResultAmend,
    LabResultCreate,
    LabResultHistoryOut,
    LabResultOut,
    LabResultReturn,
    LabResultVerify,
    LabSpecimenEventOut,
    LisIngestRequest,
    PanicFrequencyOut,
    SampleCollectionRequest,
    SpecimenCollectRequest,
    SpecimenRejectRequest,
    StatusCountOut,
    TATByTestOut,
)

router = APIRouter(prefix="/pathology", tags=["pathology"])
CriticalAlertUser = Annotated[
    AuthUser, Depends(require_roles("doctor", "lab_tech"))
]


async def _get_scoped_lab_item(
    db: AsyncSession,
    item_id: uuid.UUID,
    facility_id: uuid.UUID,
    *,
    for_update: bool = False,
) -> LabOrderItem:
    statement = (
        select(LabOrderItem)
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(LabOrderItem.id == item_id, Order.facility_id == facility_id)
    )
    if for_update:
        statement = statement.with_for_update(of=LabOrderItem)
    item = (await db.execute(statement)).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="Lab order item not found")
    return item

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
    return {"module": "pathology", "status": "stub"}


# --- #166: order receive + sample collection ---

@router.post(
    "/order-items",
    response_model=LabOrderItemOut,
    status_code=201,
)
async def create_lab_order_item(
    current_db_user: CurrentDbUser,
    payload: LabOrderItemCreate,
    order_id: uuid.UUID = Query(..., description="Existing order id (order_type=lab)"),
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("doctor", "lab_tech")),
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,

):
    order = await db.get(Order, order_id)
    if order is None or order.facility_id != current_db_user.facility_id:
        raise HTTPException(status_code=404, detail="Order not found")
    if order.order_type != "lab":
        raise HTTPException(
            status_code=422,
            detail={"code": "order_type_mismatch", "message": "A lab item requires order_type=lab"},
        )

    endpoint = f"POST /pathology/order-items?order_id={order_id}"
    if idempotency_key:
        cached = await check_idempotency(
            db,
            idempotency_key,
            endpoint,
            hash_request_body(payload),
            current_db_user.id,
        )
        if cached is not None:
            return LabOrderItemOut.model_validate(cached.response_body)

    # One allocation, no retry loop. accession_counters (0020a) hands out the
    # number atomically, so there is no collision to retry against — the loop
    # that used to be here existed only because COUNT(*)+1 raced.
    #
    # The old `except IntegrityError: await db.rollback()` was worse than the
    # race it guarded: db.rollback() discards the ENTIRE session, not the
    # failed INSERT, so anything else already written in this request went
    # with it.
    accession_number = await allocate_accession_number(
        db, prefix=LAB, facility_id=current_db_user.facility_id
    )
    site = await resolve_processing(
        db, current_db_user.facility_id, category="pathology", code=payload.test_code, name=payload.test_name,
    )
    estimated_minutes = payload.estimated_minutes
    if estimated_minutes is None:
        from app.diagnostics.models import DiagnosticTest

        diag_q = select(DiagnosticTest.turnaround_hours).where(
            DiagnosticTest.facility_id == current_db_user.facility_id,
            DiagnosticTest.category == "pathology",
            DiagnosticTest.is_active.is_(True),
        )
        if payload.test_code:
            diag_row = (
                await db.execute(diag_q.where(DiagnosticTest.code.ilike(payload.test_code)).limit(1))
            ).scalar_one_or_none()
        else:
            diag_row = (
                await db.execute(diag_q.where(DiagnosticTest.name.ilike(payload.test_name)).limit(1))
            ).scalar_one_or_none()
        if diag_row is not None and diag_row > 0:
            estimated_minutes = int(diag_row) * 60

    item = LabOrderItem(
        order_id=order_id,
        accession_number=accession_number,
        test_code=await resolve_test_code(
            db, current_db_user.facility_id, test_code=payload.test_code, test_name=payload.test_name,
        ),
        test_name=payload.test_name,
        sample_type=payload.sample_type,
        department_id=payload.department_id,
        estimated_minutes=estimated_minutes,
        status="placed",
        processing=site.processing,
        partner_lab=site.partner_lab,
        created_by=current_db_user.id,
    )
    db.add(item)
    await db.flush()
    await _write_audit_log(db, table_name="lab_order_items", row_id=item.id,
                            action="create", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.refresh(item)
    response = LabOrderItemOut.model_validate(item)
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


@router.put(
    "/order-items/{item_id}/sample-collection",
    response_model=LabOrderItemOut,
)
async def collect_sample(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: SampleCollectionRequest,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("lab_tech")),

):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )

    if item.status != "placed" and item.specimen_status not in ("pending_collection", "rejected"):
        raise HTTPException(status_code=409, detail="Sample already collected for this item")

    duplicate = (await db.execute(
        select(func.count()).select_from(LabOrderItem)
        .where(LabOrderItem.barcode == payload.barcode)
    )).scalar()
    if duplicate:
        raise HTTPException(status_code=409, detail="This barcode is already on another sample. Scan the label on this one.")

    item.status = "in_progress"
    item.specimen_status = "collected"
    item.barcode = payload.barcode
    item.collected_at = payload.collected_at or datetime.now(UTC)

    event = LabSpecimenEvent(
        lab_order_item_id=item.id,
        event_type="collected",
        performed_by=current_db_user.id,
        notes=f"Barcode assigned: {payload.barcode}",
    )
    db.add(event)

    await _write_audit_log(db, table_name="lab_order_items", row_id=item.id,
                            action="update", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(item)
    return item


@router.post(
    "/order-items/{item_id}/specimen/collect",
    response_model=LabOrderItemOut,
    dependencies=[Depends(require_roles("lab_tech"))],
)
async def specimen_collect(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: SpecimenCollectRequest,
    db: AsyncSession = Depends(get_db),
):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    if item.status != "placed" and item.specimen_status not in ("pending_collection", "rejected"):
        raise HTTPException(status_code=409, detail="Sample already collected for this item")

    duplicate = (await db.execute(
        select(func.count()).select_from(LabOrderItem)
        .where(LabOrderItem.barcode == payload.barcode)
    )).scalar()
    if duplicate:
        raise HTTPException(status_code=409, detail="This barcode is already on another sample. Scan the label on this one.")

    item.status = "in_progress"
    item.specimen_status = "collected"
    item.barcode = payload.barcode
    item.collected_at = payload.collected_at or datetime.now(UTC)

    event = LabSpecimenEvent(
        lab_order_item_id=item.id,
        event_type="collected",
        performed_by=current_db_user.id,
        notes=f"Barcode assigned: {payload.barcode}",
    )
    db.add(event)

    await _write_audit_log(db, table_name="lab_order_items", row_id=item.id,
                            action="update", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(item)
    return item


@router.post(
    "/order-items/{item_id}/specimen/receive",
    response_model=LabOrderItemOut,
    dependencies=[Depends(require_roles("lab_tech"))],
)
async def specimen_receive(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    if item.specimen_status not in ("collected", "pending_collection"):
        raise HTTPException(
            status_code=409,
            detail=f"Cannot receive specimen with current status: {item.specimen_status}",
        )

    item.specimen_status = "received"
    event = LabSpecimenEvent(
        lab_order_item_id=item.id,
        event_type="received",
        performed_by=current_db_user.id,
    )
    db.add(event)
    await db.flush()
    await db.refresh(item)
    return item


@router.post(
    "/order-items/{item_id}/specimen/reject",
    response_model=LabOrderItemOut,
    dependencies=[Depends(require_roles("lab_tech"))],
)
async def specimen_reject(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: SpecimenRejectRequest,
    db: AsyncSession = Depends(get_db),
):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    if item.status in ("completed", "released"):
        raise HTTPException(
            status_code=409,
            detail="Cannot reject specimen for completed or released test",
        )

    item.specimen_status = "rejected"
    item.rejection_reason = payload.rejection_reason

    event = LabSpecimenEvent(
        lab_order_item_id=item.id,
        event_type="rejected",
        rejection_reason=payload.rejection_reason,
        notes=payload.notes,
        performed_by=current_db_user.id,
    )
    db.add(event)

    await _write_audit_log(
        db, table_name="lab_order_items", row_id=item.id,
        action="update", actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
    )
    await db.flush()
    await db.refresh(item)
    return item


@router.post(
    "/order-items/{item_id}/specimen/recollect",
    response_model=LabOrderItemOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor"))],
)
async def specimen_recollect(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    if item.specimen_status != "rejected":
        raise HTTPException(
            status_code=409,
            detail="Recollection can only be initiated for rejected specimens",
        )

    item.specimen_status = "recollected"
    # The new sample takes over. Left "in progress", the old one stayed on the
    # worklist for good and the order never closed, whatever the new one gave.
    item.status = "cancelled"

    recollected_acc = await allocate_accession_number(
        db, prefix=LAB, facility_id=current_db_user.facility_id
    )
    new_item = LabOrderItem(
        id=uuid.uuid4(),
        order_id=item.order_id,
        accession_number=recollected_acc,
        test_code=item.test_code,
        test_name=item.test_name,
        sample_type=item.sample_type,
        department_id=item.department_id,
        status="placed",
        specimen_status="pending_collection",
        recollected_from_id=item.id,
        estimated_minutes=item.estimated_minutes,
        # A recollection goes where the first sample went.
        processing=item.processing,
        partner_lab=item.partner_lab,
        created_by=current_db_user.id,
    )
    db.add(new_item)
    await db.flush()

    event = LabSpecimenEvent(
        lab_order_item_id=item.id,
        event_type="recollected",
        notes=f"Recollected into new item {new_item.id} ({recollected_acc})",
        performed_by=current_db_user.id,
    )
    db.add(event)

    await _write_audit_log(
        db, table_name="lab_order_items", row_id=new_item.id,
        action="create", actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
    )
    await db.flush()
    await db.refresh(new_item)
    return new_item


@router.get(
    "/order-items/{item_id}/specimen/events",
    response_model=list[LabSpecimenEventOut],
    dependencies=[Depends(require_roles("lab_tech", "doctor", "nurse", "admin"))],
)
async def list_specimen_events(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    await _get_scoped_lab_item(db, item_id, current_db_user.facility_id)
    stmt = (
        select(LabSpecimenEvent)
        .where(LabSpecimenEvent.lab_order_item_id == item_id)
        .order_by(LabSpecimenEvent.created_at.asc())
    )
    res = await db.execute(stmt)
    return list(res.scalars().all())


@router.get(
    "/order-items",
    response_model=LabOrderItemListOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor", "hod", "admin"))],
)
async def list_lab_order_items(
    current_db_user: CurrentDbUser,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    status: str | None = None,
    search: Annotated[str | None, Query(
        max_length=100,
        description="Patient name, UHID or THID, order or accession number, sample barcode or test.",
    )] = None,
    db: AsyncSession = Depends(get_db),
):
    query = (
        select(
            LabOrderItem,
            Order.patient_id,
            Order.order_number,
            Order.priority,
            Order.ordered_at,
            User.full_name.label("ordered_by_name"),
        )
        .join(Order, Order.id == LabOrderItem.order_id)
        .outerjoin(User, User.id == Order.created_by)
        .where(Order.facility_id == current_db_user.facility_id)
    )
    if status:
        query = query.where(LabOrderItem.status == status)
    if search and search.strip():
        like = f"%{escape_like(search.strip())}%"
        query = query.join(Patient, Patient.id == Order.patient_id).where(or_(*(
            column.ilike(like, escape="\\")
            for column in (Patient.full_name, Patient.uhid, Patient.thid, Order.order_number,
                           LabOrderItem.accession_number, LabOrderItem.barcode, LabOrderItem.test_name))))

    total = (await db.execute(select(func.count()).select_from(query.subquery()))).scalar()
    result = await db.execute(
        query.order_by(*urgent_first(LabOrderItem))
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    rows = result.all()
    briefs = await patient_briefs(db, (pid for _, pid, *_ in rows), current_db_user.facility_id)
    items = []
    for item, pid, order_number, priority, ordered_at, ordered_by_name in rows:
        updates: dict = {
            "order_number": order_number,
            "priority": priority,
            "ordered_at": ordered_at,
            "ordered_by_name": ordered_by_name,
        }
        if pid in briefs:
            updates.update(briefs[pid].model_dump())
        out = LabOrderItemOut.model_validate(item).model_copy(update=updates)
        items.append(out)
    return LabOrderItemListOut(items=items, page=page, page_size=page_size, total=total)


async def _write_audit_log(db: AsyncSession, *, table_name: str, row_id: uuid.UUID,
                            action: str, actor_id: uuid.UUID,
                            facility_id: uuid.UUID) -> None:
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
    )

# --- #184: result entry + dual verification by a different lab professional ---

def _check_critical(result_data: dict) -> list[str]:
    """Critical flags already stored from an approved analyte rule.

    A result with no `_analytes` evaluation is not critical. The old
    haemoglobin 7–20 placeholder is not an approved limit.
    """
    analytes = result_data.get("_analytes")
    if not isinstance(analytes, dict):
        return []
    return [
        code
        for code, info in analytes.items()
        if isinstance(info, dict) and str(info.get("flag", "")).startswith("critical")
    ]


@router.get(
    "/catalogue/{test_code}/analytes",
    response_model=LabAnalyteListOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor", "nurse", "hod", "admin"))],
    summary="Get configured analytes and reference intervals for a lab test (HD-19)",
)
async def get_test_analytes(
    test_code: str,
    sex: str | None = None,
    age_days: int | None = Query(default=None, ge=0),
    db: AsyncSession = Depends(get_db),
) -> LabAnalyteListOut:
    analytes = await get_analytes_for_test(
        db, test_code, patient_sex=sex, patient_age_days=age_days
    )
    if not analytes:
        # An order from before codes were derived is asked for by its name.
        known = derive_test_code(test_code)
        if known and known != test_code:
            analytes = await get_analytes_for_test(
                db, known, patient_sex=sex, patient_age_days=age_days
            )
    return LabAnalyteListOut(items=[LabAnalyteOut.model_validate(a) for a in analytes])


@router.post(
    "/catalogue/analytes",
    response_model=LabAnalyteOut,
    status_code=201,
    dependencies=[Depends(require_roles("admin", "lab_tech"))],
    summary="Create a new analyte reference interval for a lab test",
)
async def create_lab_analyte(
    current_db_user: CurrentDbUser,
    payload: LabAnalyteCreate,
    db: AsyncSession = Depends(get_db),
) -> LabAnalyteOut:
    # The highest version wins for a test, so a new range replaces the one others use.
    await require_sole_facility(db, current_db_user.facility_id)
    latest_ver = (
        await db.execute(
            select(func.max(LabAnalyte.version)).where(
                LabAnalyte.test_code.ilike(payload.test_code),
                LabAnalyte.analyte_code.ilike(payload.analyte_code),
            )
        )
    ).scalar_one_or_none() or 0
    analyte = LabAnalyte(
        id=uuid.uuid4(),
        test_code=payload.test_code.strip().upper(),
        analyte_code=payload.analyte_code.strip().upper(),
        analyte_name=payload.analyte_name.strip(),
        value_type=payload.value_type,
        unit=payload.unit,
        reference_low=payload.reference_low,
        reference_high=payload.reference_high,
        critical_low=payload.critical_low,
        critical_high=payload.critical_high,
        sex=payload.sex,
        age_min_days=payload.age_min_days,
        age_max_days=payload.age_max_days,
        display_order=payload.display_order,
        is_required=payload.is_required,
        version=int(latest_ver) + 1,
    )
    db.add(analyte)
    await db.flush()
    await _write_audit_log(
        db,
        table_name="lab_analytes",
        row_id=analyte.id,
        action="create",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
    )
    await db.refresh(analyte)
    return LabAnalyteOut.model_validate(analyte)


@router.patch(
    "/catalogue/analytes/{analyte_id}",
    response_model=LabAnalyteOut,
    dependencies=[Depends(require_roles("admin", "lab_tech"))],
    summary="Update reference ranges or display order on an analyte definition",
)
async def update_lab_analyte(
    current_db_user: CurrentDbUser,
    analyte_id: uuid.UUID,
    payload: LabAnalyteUpdate,
    db: AsyncSession = Depends(get_db),
) -> LabAnalyteOut:
    analyte = await db.get(LabAnalyte, analyte_id)
    if analyte is None:
        raise HTTPException(status_code=404, detail="Lab analyte not found")
    await require_sole_facility(db, current_db_user.facility_id)
    before, after = {}, {}
    for field_name, val in payload.model_dump(exclude_unset=True).items():
        old = getattr(analyte, field_name)
        before[field_name] = None if old is None else str(old)
        after[field_name] = None if val is None else str(val)
        setattr(analyte, field_name, val)
    await db.flush()
    # The limits decide who gets a critical alert, so the trail holds the numbers.
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        user_id=current_db_user.id,
        action="update",
        resource_type="lab_analytes",
        resource_id=analyte.id,
        old_value=before,
        new_value=after,
    )
    await db.refresh(analyte)
    return LabAnalyteOut.model_validate(analyte)


async def _patient_demo_and_prior(
    db: AsyncSession, item: LabOrderItem
) -> tuple[str | None, int | None, dict | None]:
    from app.patients.models import Patient

    order = await db.get(Order, item.order_id)
    if order is None or order.patient_id is None:
        return None, None, None
    patient = await db.get(Patient, order.patient_id)
    sex = patient.sex if patient else None
    age_days = int(patient.age_years) * 365 if patient and patient.age_years is not None else None
    prior_analytes = None
    if item.test_code:
        prior_row = (
            await db.execute(
                select(LabResult.result_data)
                .join(LabOrderItem, LabOrderItem.id == LabResult.lab_order_item_id)
                .join(Order, Order.id == LabOrderItem.order_id)
                .where(
                    Order.patient_id == order.patient_id,
                    Order.facility_id == order.facility_id,
                    LabOrderItem.test_code.ilike(item.test_code),
                    LabOrderItem.id != item.id,
                    LabResult.is_current.is_(True),
                    LabResult.status.in_(("final", "corrected")),
                )
                .order_by(LabResult.created_at.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if isinstance(prior_row, dict) and isinstance(prior_row.get("_analytes"), dict):
            prior_analytes = prior_row["_analytes"]
    return sex, age_days, prior_analytes


@router.post(
    "/order-items/{item_id}/results",
    response_model=LabResultOut,
    status_code=201,
)
async def enter_result(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: LabResultCreate,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("lab_tech")),

):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    if item.specimen_status == "rejected":
        raise HTTPException(
            status_code=409,
            detail="Specimen was rejected. Recollect the sample before entering results.",
        )
    if item.status != "in_progress":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sample_not_ready_for_result",
                "current_status": item.status,
            },
        )

    existing = (
        await db.execute(
            select(LabResult).where(
                LabResult.lab_order_item_id == item_id,
                LabResult.is_current.is_(True),
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status_code=409,
            detail={"code": "result_already_exists", "result_id": str(existing.id)},
        )

    p_sex, p_age_days, prior_analytes = await _patient_demo_and_prior(db, item)
    try:
        evaluated_data, flagged = await evaluate_result_analytes(
            db,
            item.test_code or derive_test_code(item.test_name),
            payload.result_data,
            patient_sex=p_sex,
            patient_age_days=p_age_days,
            prior_analytes=prior_analytes,
        )
    except ValueError as e:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_result_value", "message": str(e)},
        )

    result = LabResult(
        id=uuid.uuid4(),
        lab_order_item_id=item_id,
        version=await _next_version(db, item_id),
        is_current=True,
        result_data=evaluated_data,
        remarks=payload.remarks,
        status="preliminary",
        created_by=current_db_user.id,
    )
    db.add(result)
    item.status = "completed"

    # #185 & HD-19 & HD-21: wire the critical-value check + doctor notification + durable outbox
    if flagged:
        await _publish_critical_alert(db, item, flagged, evaluated_data)

    await _write_audit_log(db, table_name="lab_results", row_id=result.id,
                            action="create", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(result)
    return result


@router.put(
    "/order-items/{item_id}/results/verify",
    response_model=LabResultOut,
)
async def verify_result(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: LabResultVerify,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("lab_tech")),

):
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    current = (await db.execute(
        select(LabResult)
        .where(LabResult.lab_order_item_id == item_id, LabResult.is_current.is_(True))
    )).scalar_one_or_none()

    if current is None:
        raise HTTPException(status_code=404, detail="No result found for this item")

    if current.status != "preliminary":
        raise HTTPException(
            status_code=409,
            detail="Only a preliminary result can be verified; use amend for a finalized result",
        )

    if str(current.created_by) == str(current_db_user.id):
        raise HTTPException(
            status_code=403,
            detail="Verifier must be different from the person who entered the result",
        )

    # Verification is a status transition on the SAME row, not a new
    # version — only amend_result (a genuine correction) mints a new
    # version. See reviewer note on PR #260.
    current.status = "final"

    item.status = "released"

    await _write_audit_log(db, table_name="lab_results", row_id=current.id,
                            action="verify", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await close_order_if_fulfilled(db, item.order_id, actor_id=current_db_user.id)
    await db.refresh(current)

    from app.integrations.abdm.hip.publisher import publish_order_document

    await publish_order_document(db, kind="lab-result", source_id=current.id,
                                 order_id=item.order_id, actor_id=current_db_user.id)
    tat_delta = current.updated_at - (item.collected_at or item.created_at)
    result_out = LabResultOut.model_validate(current)
    result_out.tat_minutes = int(tat_delta.total_seconds() // 60)
    return result_out


async def _next_version(db: AsyncSession, item_id: uuid.UUID) -> int:
    """1, unless an earlier entry was sent back for correction.

    Takes the test's row lock itself, so two people saving at once can't both
    be given the same version whichever route calls this.
    """
    await db.execute(select(LabOrderItem.id).where(LabOrderItem.id == item_id).with_for_update())
    last = await db.scalar(
        select(LabResult.version)
        .where(LabResult.lab_order_item_id == item_id)
        .order_by(LabResult.version.desc())
        .limit(1)
    )
    return (last or 0) + 1


@router.put(
    "/order-items/{item_id}/results/return",
    response_model=LabOrderItemOut,
    dependencies=[Depends(require_roles("lab_tech"))],
)
async def return_result_for_correction(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: LabResultReturn,
    db: AsyncSession = Depends(get_db),
):
    """Take back an entry that nobody has released yet, so it is entered again.

    Without this a wrong value could only be corrected by releasing it first.
    The entry stays in the history with the reason. Any lab professional may
    do it, the one who mistyped it too: it releases nothing.
    """
    item = await _get_scoped_lab_item(db, item_id, current_db_user.facility_id, for_update=True)
    current = (await db.execute(
        select(LabResult)
        .where(LabResult.lab_order_item_id == item_id, LabResult.is_current.is_(True))
    )).scalar_one_or_none()
    if current is None:
        raise HTTPException(status_code=404, detail="No result found for this item")
    if current.status != "preliminary":
        raise HTTPException(status_code=409, detail="This result is already released. Amend it instead.")

    current.is_current = False
    current.amendment_reason = payload.reason
    item.status = "in_progress"
    await _write_audit_log(db, table_name="lab_results", row_id=current.id,
                            action="update", actor_id=current_db_user.id,
                            facility_id=current_db_user.facility_id)
    await db.flush()
    await db.refresh(item)
    return item


# --- #218: report amendment (version rows, locked originals, history API) ---

@router.put(
    "/order-items/{item_id}/results/amend",
    response_model=LabCorrectionOut,
    status_code=202,
)
async def amend_result(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    payload: LabResultAmend,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("lab_tech")),

):
    """Enter a change to a released result. It takes effect once a pathologist
    or lab supervisor other than the person asking has approved it."""
    item = await _get_scoped_lab_item(
        db, item_id, current_db_user.facility_id, for_update=True
    )
    current = (await db.execute(
        select(LabResult)
        .where(LabResult.lab_order_item_id == item_id, LabResult.is_current.is_(True))
    )).scalar_one_or_none()

    if current is None:
        raise HTTPException(status_code=404, detail="No result found for this item")
    if current.status not in ("final", "corrected"):
        raise HTTPException(status_code=409, detail="Only a finalized or corrected result can be amended")

    raw_next = payload.result_data if payload.result_data is not None else current.result_data
    p_sex, p_age_days, prior_analytes = await _patient_demo_and_prior(db, item)
    try:
        evaluated_data, _ = await evaluate_result_analytes(
            db,
            item.test_code or derive_test_code(item.test_name),
            dict(raw_next),
            patient_sex=p_sex,
            patient_age_days=p_age_days,
            prior_analytes=prior_analytes,
        )
    except ValueError as e:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_result_value", "message": str(e)},
        )

    row = await corrections.request_correction(
        db, item=item, current=current, result_data=evaluated_data,
        remarks=payload.remarks if payload.remarks is not None else current.remarks,
        reason=payload.amendment_reason, user=current_db_user,
    )
    return (await corrections.describe(db, [row], user=current_db_user))[0]


@router.get(
    "/result-corrections",
    response_model=LabCorrectionListOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor"))],
)
async def list_result_corrections(
    current_db_user: CurrentDbUser,
    status: Annotated[Literal["pending", "approved", "rejected"] | None, Query()] = None,
    db: AsyncSession = Depends(get_db),
) -> LabCorrectionListOut:
    return LabCorrectionListOut(items=await corrections.list_corrections(db, user=current_db_user, status=status))


@router.post(
    "/result-corrections/{correction_id}/approve",
    response_model=LabResultOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor"))],
)
async def approve_result_correction(
    correction_id: uuid.UUID, current_db_user: CurrentDbUser,
    idempotency_key: RequiredIdempotencyKey, db: AsyncSession = Depends(get_db),
) -> LabResultOut:
    """The second signature. The corrected values become the result, and the
    released ones stay in its history."""
    item_id = await corrections.scoped_correction(db, correction_id, current_db_user.facility_id)
    item = await _get_scoped_lab_item(db, item_id, current_db_user.facility_id, for_update=True)
    endpoint = "POST /pathology/result-corrections/{correction_id}/approve"
    cached = await check_idempotency(db, idempotency_key, endpoint, str(correction_id), current_db_user.id)
    if cached is not None:
        return LabResultOut.model_validate(cached.response_body)
    result = await corrections.approve(db, correction_id=correction_id, user=current_db_user)
    if flagged := _check_critical(result.result_data):
        await _publish_critical_alert(db, item, flagged, result.result_data)
    await db.refresh(result)
    from app.integrations.abdm.hip.publisher import publish_order_document

    await publish_order_document(db, kind="lab-result", source_id=result.id,
                                 order_id=item.order_id, actor_id=current_db_user.id)
    out = LabResultOut.model_validate(result)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.post(
    "/result-corrections/{correction_id}/reject",
    response_model=LabCorrectionOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor"))],
)
async def reject_result_correction(
    correction_id: uuid.UUID, payload: LabCorrectionReject, current_db_user: CurrentDbUser,
    idempotency_key: RequiredIdempotencyKey, db: AsyncSession = Depends(get_db),
) -> LabCorrectionOut:
    """Refuse a change, or take back your own. The released result stands."""
    item_id = await corrections.scoped_correction(db, correction_id, current_db_user.facility_id)
    await _get_scoped_lab_item(db, item_id, current_db_user.facility_id, for_update=True)
    endpoint = "POST /pathology/result-corrections/{correction_id}/reject"
    cached = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(payload, correction_id), current_db_user.id)
    if cached is not None:
        return LabCorrectionOut.model_validate(cached.response_body)
    row = await corrections.reject(db, correction_id=correction_id, user=current_db_user, note=payload.reason)
    out = (await corrections.describe(db, [row], user=current_db_user))[0]
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.get(
    "/order-items/{item_id}/results/history",
    response_model=LabResultHistoryOut,
    dependencies=[Depends(require_roles("lab_tech", "doctor", "nurse", "hod", "admin", "auditor"))],
)
async def get_result_history(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    await _get_scoped_lab_item(db, item_id, current_db_user.facility_id)
    result = await db.execute(
        select(LabResult)
        .where(LabResult.lab_order_item_id == item_id)
        .order_by(LabResult.version.asc())
    )
    rows = result.scalars().all()
    if not rows:
        raise HTTPException(status_code=404, detail="No results found for this item")
    entered, approved = await corrections.history_names(db, rows)
    pending = await corrections.pending_for(db, item_id)
    return LabResultHistoryOut(
        items=[
            LabResultOut.model_validate(row).model_copy(update={
                "created_by_name": entered.get(row.created_by), "approved_by_name": approved.get(row.id)})
            for row in rows
        ],
        pending_correction=(
            (await corrections.describe(db, [pending], user=current_db_user))[0] if pending is not None else None),
    )


@router.post(
    "/lis/ingest",
    response_model=LabResultOut,
    status_code=201,
    dependencies=[Depends(require_roles("lab_tech", "admin"))],
    summary="Ingest structured analyzer result by specimen barcode or accession number",
)
async def ingest_lis_result(
    current_db_user: CurrentDbUser,
    payload: LisIngestRequest,
    db: AsyncSession = Depends(get_db),
):
    if not payload.barcode and not payload.accession_number:
        raise HTTPException(status_code=422, detail="Provide either barcode or accession_number")
    stmt = (
        select(LabOrderItem)
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(Order.facility_id == current_db_user.facility_id)
    )
    if payload.barcode:
        stmt = stmt.where(LabOrderItem.barcode == payload.barcode.strip())
    else:
        stmt = stmt.where(LabOrderItem.accession_number == payload.accession_number.strip())
    item = (await db.execute(stmt.with_for_update(of=LabOrderItem))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="Matching lab order item not found")
    if item.specimen_status == "rejected":
        raise HTTPException(status_code=409, detail="Specimen was rejected and cannot accept analyzer results")
    if item.status == "placed":
        item.status = "in_progress"
        item.specimen_status = "received"
    if item.status != "in_progress":
        raise HTTPException(status_code=409, detail="Result already exists for this lab item")

    p_sex, p_age_days, prior_analytes = await _patient_demo_and_prior(db, item)
    try:
        evaluated_data, flagged = await evaluate_result_analytes(
            db,
            item.test_code or derive_test_code(item.test_name),
            dict(payload.results),
            patient_sex=p_sex,
            patient_age_days=p_age_days,
            prior_analytes=prior_analytes,
        )
    except ValueError as e:
        raise HTTPException(status_code=422, detail={"code": "invalid_result_value", "message": str(e)})

    remark = payload.remarks or (f"LIS ingest ({payload.analyzer_id})" if payload.analyzer_id else "LIS analyzer ingest")
    result = LabResult(
        id=uuid.uuid4(),
        lab_order_item_id=item.id,
        version=await _next_version(db, item.id),
        is_current=True,
        result_data=evaluated_data,
        remarks=remark,
        status="preliminary",
        created_by=current_db_user.id,
    )
    db.add(result)
    item.status = "completed"
    if flagged:
        await _publish_critical_alert(db, item, flagged, evaluated_data)
    await _write_audit_log(
        db,
        table_name="lab_results",
        row_id=result.id,
        action="create",
        actor_id=current_db_user.id,
        facility_id=current_db_user.facility_id,
    )
    await db.flush()
    await db.refresh(result)
    return result


async def _correction_notice(db: AsyncSession, current: LabResult, timezone: str) -> str:
    """What a corrected report has to say: that it was changed, why, by whom,
    and what the report that is already in somebody's hands says instead."""
    entered, approved = await corrections.history_names(db, [current])
    earlier = (
        await db.execute(
            select(LabResult).where(
                LabResult.lab_order_item_id == current.lab_order_item_id,
                LabResult.version < current.version,
                LabResult.status.in_(("final", "corrected")),
            ).order_by(LabResult.version.desc()).limit(1)
        )
    ).scalar_one_or_none()
    when = current.created_at.astimezone(ZoneInfo(timezone)).strftime("%d %b %Y, %I:%M %p")
    people = [f"entered by {entered[current.created_by]}"] if current.created_by in entered else []
    if current.id in approved:
        people.append(f"approved by {approved[current.id]}")
    values = "; ".join(
        " ".join(filter(None, [f"{row['name']}: {row['value'] or '—'}", row["unit"]]))
        for row in result_rows(earlier.result_data)
    ) if earlier is not None else ""
    lines = [
        f"<strong>CORRECTED REPORT</strong> · {html_escape(', '.join([when, *people]))}",
        f"<strong>Reason:</strong> {html_escape(current.amendment_reason or '—')}",
    ]
    if values:
        lines.append(f"<strong>Earlier released result (no longer valid):</strong> {html_escape(values)}")
    return (
        '<div style="margin-top:14px;font-size:13px;border:2px solid #111;padding:10px">'
        + "<br>".join(lines) + "</div>"
    )


@router.get(
    "/order-items/{item_id}/report",
    response_class=HTMLResponse,
    dependencies=[Depends(require_roles("lab_tech", "doctor", "nurse", "hod", "admin"))],
    summary="Printable NABL-formatted laboratory report",
)
async def get_printable_lab_report(
    current_db_user: CurrentDbUser,
    item_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
):
    from app.patients.models import Patient
    from app.users.models import Facility

    item = await _get_scoped_lab_item(db, item_id, current_db_user.facility_id)
    current = (
        await db.execute(
            select(LabResult).where(
                LabResult.lab_order_item_id == item_id,
                LabResult.is_current.is_(True),
            )
        )
    ).scalar_one_or_none()
    if current is None:
        raise HTTPException(status_code=404, detail="No result available for printable report")
    order = await db.get(Order, item.order_id)
    patient = await db.get(Patient, order.patient_id) if order and order.patient_id else None
    facility = await db.get(Facility, current_db_user.facility_id)

    rows_html = []
    for row in result_rows(current.result_data):
        badge = f" <strong>[{html_escape(row['flag'].replace('_', ' ').upper())}]</strong>" if row["flag"] else ""
        rows_html.append(
            f"<tr><td>{html_escape(row['name'])}</td>"
            f"<td>{html_escape(row['value'] or '—')}{badge}</td>"
            f"<td>{html_escape(row['unit'] or '—')}</td>"
            f"<td>{html_escape(row['reference_range'] or '—')}</td></tr>"
        )

    correction_html = ""
    if current.status == "corrected":
        correction_html = await _correction_notice(db, current, facility.timezone if facility else "Asia/Kolkata")

    html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Lab Report {html_escape(item.accession_number)}</title>
<style>body{{font-family:system-ui,sans-serif;max-width:780px;margin:24px auto;color:#111}}
table{{width:100%;border-collapse:collapse;margin-top:16px}}th,td{{border:1px solid #d1d5db;padding:8px;text-align:left;font-size:13px}}
th{{background:#f3f4f6}}.meta{{display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:13px;border:1px solid #e5e7eb;padding:12px;border-radius:8px}}</style>
</head><body>
<h2>{html_escape(facility.name if facility else 'HealthDoc Laboratory')}</h2>
<p><strong>Laboratory Report</strong> · Accession: {html_escape(item.accession_number)} · Status: {html_escape(current.status.upper())}</p>
<div class="meta">
  <div><strong>Patient:</strong> {html_escape(patient.full_name if patient else '—')}</div>
  <div><strong>UHID:</strong> {html_escape((patient.uhid or patient.thid) if patient else '—')}</div>
  <div><strong>Test:</strong> {html_escape(item.test_name)} ({html_escape(item.test_code or '—')})</div>
  <div><strong>Sample:</strong> {html_escape(item.sample_type)} · Barcode: {html_escape(item.barcode or '—')}</div>
</div>
<table><thead><tr><th>Parameter</th><th>Result</th><th>Unit</th><th>Reference Range</th></tr></thead>
<tbody>{''.join(rows_html)}</tbody></table>
{correction_html}
<p style="margin-top:14px;font-size:13px"><strong>Remarks:</strong> {html_escape(current.remarks or 'None')}</p>
</body></html>"""
    return HTMLResponse(content=html)


# --- #231: Lab MIS summary - TAT by test, status counts, panic frequency ---

@router.get(
    "/mis/summary",
    response_model=LabMISSummaryOut,
)
async def lab_mis_summary(
    current_db_user: CurrentDbUser,
    date_from: datetime = Query(..., description="Range start, inclusive"),
    date_to: datetime = Query(..., description="Range end, inclusive"),
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_roles("lab_tech", "doctor")),
):
    """
    Aggregates lab order items and results created within [date_from, date_to].
    Computed on the fly (not stored) - fine at current data volumes, per the
    same pattern as the single-item TAT calc in verify_result.
    """
    items_result = await db.execute(
        select(LabOrderItem)
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(
            Order.facility_id == current_db_user.facility_id,
            LabOrderItem.created_at >= date_from,
            LabOrderItem.created_at <= date_to,
        )
    )
    items = items_result.scalars().all()
    total_orders = len(items)

    status_counts: dict[str, int] = {}
    for item in items:
        status_counts[item.status] = status_counts.get(item.status, 0) + 1
    order_counts_by_status = [
        StatusCountOut(status=status_name, count=count)
        for status_name, count in status_counts.items()
    ]

    results_rows = (await db.execute(
        select(LabResult, LabOrderItem)
        .join(LabOrderItem, LabResult.lab_order_item_id == LabOrderItem.id)
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(
            Order.facility_id == current_db_user.facility_id,
            LabResult.is_current.is_(True),
            LabResult.created_at >= date_from,
            LabResult.created_at <= date_to,
            LabResult.status.in_(["final", "corrected"]),
        )
    )).all()
    total_results = len(results_rows)

    from app.audit.models import AuditLog

    res_ids = [r.id for r, _ in results_rows]
    verified_times: dict[uuid.UUID, datetime] = {}
    if res_ids:
        verified_times = dict(
            (
                await db.execute(
                    select(AuditLog.resource_id, func.min(AuditLog.created_at))
                    .where(
                        AuditLog.facility_id == current_db_user.facility_id,
                        AuditLog.resource_type == "lab_results",
                        AuditLog.action == "verify",
                        AuditLog.resource_id.in_(res_ids),
                    )
                    .group_by(AuditLog.resource_id)
                )
            ).all()
        )

    tat_map: dict[str, list[float]] = {}
    panic_map: dict[str, dict[str, int]] = {}

    for result, item in results_rows:
        baseline = item.collected_at or item.created_at
        release_ts = verified_times.get(result.id) or result.updated_at or result.created_at
        tat_minutes = max(0.0, (release_ts - baseline).total_seconds() / 60)
        tat_map.setdefault(item.test_name, []).append(tat_minutes)

        panic_map.setdefault(item.test_name, {"critical": 0, "total": 0})
        panic_map[item.test_name]["total"] += 1
        if _check_critical(result.result_data):
            panic_map[item.test_name]["critical"] += 1
    tat_by_test = [
        TATByTestOut(
            test_name=name,
            sample_count=len(values),
            avg_tat_minutes=round(mean(values), 1) if values else None,
            median_tat_minutes=round(median(values), 1) if values else None,
        )
        for name, values in tat_map.items()
    ]

    panic_frequency = [
        PanicFrequencyOut(
            test_name=name,
            critical_count=stats["critical"],
            total_count=stats["total"],
            panic_rate_pct=round((stats["critical"] / stats["total"]) * 100, 1) if stats["total"] else 0.0,
        )
        for name, stats in panic_map.items()
    ]

    return LabMISSummaryOut(
        date_from=date_from,
        date_to=date_to,
        tat_by_test=tat_by_test,
        order_counts_by_status=order_counts_by_status,
        total_orders=total_orders,
        total_results=total_results,
        panic_frequency=panic_frequency,
    )


# --- #185: critical value flag -> notify ordering doctor via SSE ---

_critical_alert_subscribers: dict[str, list[asyncio.Queue]] = {}


def _critical_alert_subscriber_key(current_db_user) -> str:
    """Doctors receive their orders; lab professionals receive their facility.

    The original registry used only users.id, which is correct for an ordering
    doctor but makes a lab-tech subscription permanently silent: alerts are
    published to the doctor's id, never to the technician who entered them.
    """
    if "doctor" in current_db_user.roles:
        return f"doctor:{current_db_user.id}"
    return f"facility:{current_db_user.facility_id}:lab"


async def _resolve_ordering_doctor_id(db: AsyncSession, item: LabOrderItem) -> uuid.UUID | None:
    try:
        from app.opd.models import Encounter
    except ImportError:
        return None

    order = await db.get(Order, item.order_id)
    if order is None:
        return None
    encounter = await db.get(Encounter, order.encounter_id)
    if encounter is None:
        return None
    return encounter.provider_user_id


async def _publish_critical_alert(
    db: AsyncSession,
    item: LabOrderItem,
    flagged_fields: list[str],
    result_data: dict | None = None,
) -> None:
    doctor_id = await _resolve_ordering_doctor_id(db, item)

    from app.orders.models import Order
    order = await db.get(Order, item.order_id)
    if order is None:
        return

    # HD-21: Persist durable CriticalAlert records in the database transaction
    analytes_dict = (result_data or {}).get("_analytes", {})
    created_alert_ids: list[str] = []
    for field in flagged_fields:
        analyte_info = analytes_dict.get(field, {})
        raw_val = analyte_info.get("value")
        if raw_val is None and result_data:
            raw_val = result_data.get(field)
        try:
            num_val = float(raw_val) if raw_val is not None else 0.0
        except (ValueError, TypeError):
            num_val = 0.0

        alert = CriticalAlert(
            id=uuid.uuid4(),
            facility_id=order.facility_id,
            patient_id=getattr(order, "patient_id", None) or uuid.uuid4(),
            visit_id=getattr(order, "visit_id", None),
            order_id=getattr(order, "id", None) or item.order_id,
            test_code=getattr(item, "test_code", None) or "UNKNOWN",
            analyte_code=field,
            analyte_name=analyte_info.get("analyte_name", field),
            value=num_val,
            unit=analyte_info.get("unit"),
            critical_low=analyte_info.get("critical_low"),
            critical_high=analyte_info.get("critical_high"),
            severity="critical",
            status="unacknowledged",
        )
        db.add(alert)
        await db.flush()
        created_alert_ids.append(str(alert.id))

    try:
        from app.notifications.models import NotificationHistory
        notification = NotificationHistory(
            event_type="lab_critical_result",
            payload={
                "lab_order_item_id": str(item.id),
                "accession_number": item.accession_number,
                "flagged_field_count": len(flagged_fields),
                "critical_alert_ids": created_alert_ids,
            },
            department_id=item.department_id,
            facility_id=order.facility_id,
        )
        db.add(notification)
        await db.flush()
    except ImportError:
        pass

    live_message = json.dumps({
        "lab_order_item_id": str(item.id),
        "accession_number": item.accession_number,
        "critical_alert_ids": created_alert_ids,
        "patient_id": str(getattr(order, "patient_id", "") or ""),
    })
    subscriber_keys = [f"facility:{order.facility_id}:lab"]
    if doctor_id is not None:
        subscriber_keys.append(f"doctor:{doctor_id}")
    delivered: set[int] = set()
    for subscriber_key in subscriber_keys:
        for queue in _critical_alert_subscribers.get(subscriber_key, []):
            if id(queue) not in delivered:
                await queue.put(live_message)
                delivered.add(id(queue))
        try:
            from app.common.redis import get_redis

            r = get_redis()
            if r is not None:
                await r.publish(f"hd:critical_alerts:{subscriber_key}", live_message)
        except Exception:
            pass


async def _taken_back_alerts(db: AsyncSession, alerts: list[CriticalAlert]) -> set[uuid.UUID]:
    """Alerts whose value the lab took back before release.

    They stay on the list, because the corrected value may be critical too,
    but a clinician must see that the number itself no longer stands.
    """
    rows = (await db.execute(
        select(LabOrderItem.order_id, LabResult.is_current, LabResult.status, LabResult.result_data)
        .join(LabOrderItem, LabOrderItem.id == LabResult.lab_order_item_id)
        .where(LabOrderItem.order_id.in_({alert.order_id for alert in alerts}))
    )).all() if alerts else []
    standing: set[tuple] = set()
    returned: set[tuple] = set()
    for order_id, is_current, status, data in rows:
        if not is_current and status != "preliminary":
            continue
        for code, info in (data.get("_analytes") or {}).items():
            (standing if is_current else returned).add((order_id, code, info.get("value")))
    gone = returned - standing
    return {a.id for a in alerts if (a.order_id, a.analyte_code, float(a.value)) in gone}


async def _alert_accessions(db: AsyncSession, alerts: list[CriticalAlert]) -> dict[uuid.UUID, str]:
    """The sample or scan number behind each alert.

    An alert keeps only its order. The window showed the first eight characters
    of that id, which nobody in the hospital can look up.
    """
    order_ids = {alert.order_id for alert in alerts if alert.order_id is not None}
    if not order_ids:
        return {}
    from app.radiology.models import RadiologyOrderItem

    numbers: dict[tuple[uuid.UUID, str], str] = {}
    for order_id, code, number in (
        await db.execute(
            select(LabOrderItem.order_id, LabOrderItem.test_code, LabOrderItem.accession_number)
            .where(LabOrderItem.order_id.in_(order_ids))
        )
    ).all():
        numbers[(order_id, code or "UNKNOWN")] = number
    for order_id, modality, number in (
        await db.execute(
            select(RadiologyOrderItem.order_id, RadiologyOrderItem.modality, RadiologyOrderItem.accession_number)
            .where(RadiologyOrderItem.order_id.in_(order_ids))
        )
    ).all():
        numbers.setdefault((order_id, modality.upper()[:20]), number)
    return {
        alert.id: numbers[(alert.order_id, alert.test_code)]
        for alert in alerts
        if (alert.order_id, alert.test_code) in numbers
    }


@router.get(
    "/critical-alerts",
    response_model=CriticalAlertListOut,
    dependencies=[Depends(require_roles("doctor", "nurse", "lab_tech", "hod", "admin"))],
)
async def list_critical_alerts(
    current_db_user: CurrentDbUser,
    status: str | None = None,
    patient_id: uuid.UUID | None = None,
    since_cursor: datetime | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    db: AsyncSession = Depends(get_db),
):
    stmt = (
        select(CriticalAlert)
        .where(CriticalAlert.facility_id == current_db_user.facility_id)
    )
    if status and status != "all":
        stmt = stmt.where(CriticalAlert.status == status)
    if patient_id is not None:
        stmt = stmt.where(CriticalAlert.patient_id == patient_id)
    if since_cursor is not None:
        stmt = stmt.where(CriticalAlert.created_at > since_cursor)

    stmt = stmt.order_by(CriticalAlert.created_at.desc()).limit(limit)
    res = await db.execute(stmt)
    items = list(res.scalars().all())

    count_stmt = (
        select(func.count())
        .select_from(CriticalAlert)
        .where(CriticalAlert.facility_id == current_db_user.facility_id)
    )
    if status and status != "all":
        count_stmt = count_stmt.where(CriticalAlert.status == status)
    total = (await db.execute(count_stmt)).scalar() or len(items)

    pids = [x.patient_id for x in items if x.patient_id is not None]
    briefs = await patient_briefs(db, pids, current_db_user.facility_id) if pids else {}
    ward_by_patient: dict[uuid.UUID, str] = {}
    if pids:
        from app.admissions.models import Admission, Ward

        ward_rows = (
            await db.execute(
                select(Admission.patient_id, Ward.name)
                .join(Ward, Ward.id == Admission.ward_id)
                .where(
                    Admission.patient_id.in_(pids),
                    Ward.facility_id == current_db_user.facility_id,
                    Admission.status == "admitted",
                )
            )
        ).all()
        ward_by_patient = dict(ward_rows)

    accessions = await _alert_accessions(db, items)
    taken_back = await _taken_back_alerts(db, items)
    enriched: list[CriticalAlertOut] = []
    for x in items:
        out = CriticalAlertOut.model_validate(x)
        brief = briefs.get(x.patient_id)
        updates: dict[str, object] = {"accession_number": accessions.get(x.id), "taken_back": x.id in taken_back}
        if brief is not None:
            updates["patient_name"] = brief.patient_name
            updates["patient_uhid"] = brief.patient_uhid
        if x.patient_id in ward_by_patient:
            updates["ward_name"] = ward_by_patient[x.patient_id]
        enriched.append(out.model_copy(update=updates))

    next_cursor = items[0].created_at.isoformat() if items else None
    return CriticalAlertListOut(
        items=enriched,
        cursor=next_cursor,
        total=total,
    )


@router.post(
    "/critical-alerts/{alert_id}/acknowledge",
    response_model=CriticalAlertOut,
    dependencies=[Depends(require_roles("doctor", "nurse"))],
)
async def acknowledge_critical_alert(
    current_db_user: CurrentDbUser,
    alert_id: uuid.UUID,
    payload: CriticalAlertAcknowledgeRequest,
    db: AsyncSession = Depends(get_db),
):
    stmt = select(CriticalAlert).where(
        CriticalAlert.id == alert_id,
        CriticalAlert.facility_id == current_db_user.facility_id,
    ).with_for_update()
    alert = (await db.execute(stmt)).scalar_one_or_none()
    if alert is None:
        raise HTTPException(status_code=404, detail="Critical alert not found")

    if alert.status == "acknowledged":
        return CriticalAlertOut.model_validate(alert)

    alert.status = "acknowledged"
    alert.acknowledged_by = current_db_user.id
    alert.acknowledged_at = datetime.now(UTC)
    alert.acknowledgement_note = payload.acknowledgement_note

    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        user_id=current_db_user.id,
        action="acknowledge",
        resource_type="critical_alerts",
        resource_id=alert.id,
        new_value={
            "status": "acknowledged",
            "acknowledged_at": alert.acknowledged_at.isoformat(),
            "note": alert.acknowledgement_note,
        },
    )
    await db.flush()
    await db.refresh(alert)
    return CriticalAlertOut.model_validate(alert)


@router.get("/critical-alerts/stream")
async def critical_alerts_stream(
    current_user: CriticalAlertUser,
):
    # Do not inject CurrentDbUser here. It depends on get_db(), and a yielded
    # FastAPI dependency stays alive for the lifetime of a stream.
    # Every open doctor tab therefore held one SQLAlchemy connection forever;
    # after five tabs the pool was exhausted and even /health stopped
    # responding. Resolve the app user in a short, explicitly closed session
    # before returning the stream instead.
    async with SessionLocal() as db:
        current_db_user = await get_current_db_user(current_user, db)
    refuse_too_many_streams(current_db_user.id)

    subscriber_key = _critical_alert_subscriber_key(current_db_user)

    async def event_generator():
        # Subscribed in here, not before: a client that leaves before the first
        # frame never starts this body, and its queue would never be removed.
        queue: asyncio.Queue = asyncio.Queue()
        _critical_alert_subscribers.setdefault(subscriber_key, []).append(queue)
        try:
            # Flush the response headers immediately. Without an initial frame,
            # browsers and reverse proxies can leave fetch() pending until the
            # first real critical result—which makes connection failures
            # indistinguishable from a healthy, quiet laboratory.
            yield ": connected\n\n"
            while True:
                try:
                    message = await asyncio.wait_for(queue.get(), timeout=HEARTBEAT_SECONDS)
                except TimeoutError:
                    yield HEARTBEAT_FRAME
                    continue
                yield f"data: {message}\n\n"
        finally:
            subscribers = _critical_alert_subscribers.get(subscriber_key, [])
            if queue in subscribers:
                subscribers.remove(queue)
            if not subscribers:
                _critical_alert_subscribers.pop(subscriber_key, None)

    return LiveStream(counted_stream(current_db_user.id, event_generator()))
