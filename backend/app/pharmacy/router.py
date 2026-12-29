from datetime import date
from typing import Annotated
import uuid
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.sse import (
    HEARTBEAT_FRAME, HEARTBEAT_SECONDS, LiveStream, counted_stream, refuse_too_many_streams,
)
from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.auth.deps import AuthUser, CurrentDbUser, get_current_db_user, require_roles
from app.common.clinical_write import ClinicalWriteKey, clinical_write
from app.common.db import SessionLocal, get_db
from app.common.idempotency import (
    check_idempotency,
    hash_request_body,
    missing_idempotency_key,
    record_idempotent_response,
)
from app.common.modules import require_module
from app.common.redis import stock_alert_channel, subscribe
from app.pharmacy.schemas import (
    ApproverCandidateListOut,
    GrnListOut,
    IndentListOut,
    AdjustmentListOut,
    SupplierCreate,
    SupplierListOut,
    SupplierOut,
    StockLocationCreate,
    StockLocationListOut,
    StockLocationOut,
    DispenseCreate,
    DispenseItemOut,
    DispenseOut,
    ExpiryTrackerResponse,
    MedicineAlternativesResponse,
    MedicineSearchResponse,
    PharmacyMisReport,
    DecidedSubstitutionResponse,
    PendingSubstitutionResponse,
    PrescriptionDispenseHistoryOut,
    PrescriptionQueueResponse,
    SubstitutionApprovalRequest,
    GrnCreate,
    GrnOut,
    GrnUpdate,
    GrnVerifyRequest,
    IndentCreate,
    IndentOut,
    IndentApprovalRequest,
    ReorderAlertsResponse,
    AdjustmentCreate,
    AdjustmentOut,
    AdjustmentApprovalRequest,
    PharmacyReturnCreate,
    PharmacyReturnListOut,
    PharmacyReturnOut,
    ReturnWardOut,
    WardIssuedItemListOut,
    PatientDispensedItemListOut,
)
from app.pharmacy.service import (
    create_pharmacy_return,
    list_patient_dispensed_items,
    list_pharmacy_returns,
    list_return_wards,
    list_ward_issued_items,
    list_adjustment_candidates,
    list_grns,
    list_indents,
    list_adjustments,
    list_suppliers,
    list_stock_locations,
    approve_substitution,
    create_dispense,
    get_pharmacy_mis_report,
    get_expiry_tracker,
    get_prescription_queue,
    get_decided_substitutions,
    get_pending_substitutions,
    list_medicine_alternatives,
    search_medicines,
    list_dispenses_for_prescription,
    create_grn,
    get_grn,
    update_grn,
    cancel_grn,
    verify_grn,
    create_indent,
    approve_indent,
    cancel_indent,
    issue_indent,
    get_reorder_alerts,
    create_adjustment,
    approve_adjustment,
)
from app.wards.scope import is_department_scoped

_CREATE_DISPENSE_ENDPOINT = "POST /pharmacy/dispenses"

router = APIRouter(prefix="/pharmacy", tags=["pharmacy"])

#: For the live stream, which checks the module itself instead of through a
#: dependency that would hold a database connection while it stays open.
_require_pharmacy = require_module("pharmacy")

DbSession = Annotated[AsyncSession, Depends(get_db)]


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
    return {"module": "pharmacy", "status": "ok"}


@router.get(
    "/queue",
    response_model=PrescriptionQueueResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def prescription_queue(
    current_user: CurrentDbUser,
    db: DbSession,
    department_id: UUID | None = None,
    status: str | None = None,
    q: str | None = Query(default=None, max_length=100),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
) -> PrescriptionQueueResponse:
    return await get_prescription_queue(
        db,
        facility_id=current_user.facility_id,
        department_id=department_id,
        status=status,
        q=q,
        page=page,
        page_size=page_size,
    )


@router.get(
    "/prescriptions/{prescription_id}/dispenses",
    response_model=PrescriptionDispenseHistoryOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "doctor")),
    ],
)
async def get_prescription_dispenses_endpoint(
    prescription_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
) -> PrescriptionDispenseHistoryOut:
    return await list_dispenses_for_prescription(
        db, prescription_id=prescription_id, facility_id=current_user.facility_id
    )


@router.get(
    "/medicines/search",
    response_model=MedicineSearchResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        # HOD raises indents and picks medicines on the same search; without
        # the role it got a 403 that the screen showed as "no medicines".
        # A nurse raises them too, for the ward.
        Depends(require_roles("pharmacist", "admin", "doctor", "hod", "nurse")),
    ],
)
async def medicine_search(
    current_user: CurrentDbUser,
    db: DbSession,
    # Empty lists the catalogue (first page), so a desk can pick without
    # knowing the spelling (QA 17 Oct 2026).
    q: str = Query(default="", max_length=80),
    in_stock_only: bool = Query(default=False),
    limit: int = Query(default=20, ge=1, le=50),
) -> MedicineSearchResponse:
    results = await search_medicines(
        db,
        q=q,
        facility_id=current_user.facility_id,
        limit=limit,
        in_stock_only=in_stock_only,
    )
    return MedicineSearchResponse(items=results)


@router.get(
    "/medicines/{item_id}/alternatives",
    response_model=MedicineAlternativesResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "doctor", "hod")),
    ],
)
async def medicine_alternatives(
    item_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
    limit: int = Query(default=10, ge=1, le=25),
) -> MedicineAlternativesResponse:
    return await list_medicine_alternatives(
        db, item_id=item_id, facility_id=current_user.facility_id, limit=limit
    )


@router.get(
    "/expiry-tracker",
    response_model=ExpiryTrackerResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def expiry_tracker_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    stock_location_id: UUID | None = None,
    threshold_days: int = Query(default=30, ge=1),
) -> ExpiryTrackerResponse:
    return await get_expiry_tracker(
        db,
        facility_id=current_user.facility_id,
        stock_location_id=stock_location_id,
        threshold_days=threshold_days,
    )


@router.get("/stock-alerts")
async def stock_alerts_sse(
    current_user: Annotated[AuthUser, Depends(require_roles("pharmacist", "admin"))],
):
    # No CurrentDbUser and no require_module() dependency: both hold a database
    # connection until the response ends, and this one ends when the tab closes.
    async with SessionLocal() as db:
        await _require_pharmacy(current_user, db)
        caller = await get_current_db_user(current_user, db)
    refuse_too_many_streams(caller.id)

    async def event_generator():
        async with subscribe(stock_alert_channel(caller.facility_id)) as pubsub:
            idle = 0.0
            while True:
                message = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
                if message is None:
                    idle += 1.0
                    if idle >= HEARTBEAT_SECONDS:
                        idle = 0.0
                        yield HEARTBEAT_FRAME
                    continue
                idle = 0.0
                if message.get("type") == "message":
                    yield f"data: {message.get('data')}\n\n"

    return LiveStream(counted_stream(caller.id, event_generator()))


@router.post(
    "/dispenses",
    response_model=DispenseOut,
    status_code=201,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist")),
    ],
)
async def create_dispense_endpoint(
    payload: DispenseCreate,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> DispenseOut:
    if not idempotency_key:
        raise missing_idempotency_key()

    request_hash = hash_request_body(payload)
    existing = await check_idempotency(
        db, idempotency_key, _CREATE_DISPENSE_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body

    result = await create_dispense(
        db,
        payload,
        current_user_id=current_user.id,
        facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _CREATE_DISPENSE_ENDPOINT, 201, response_body, current_user.id
    )
    return result


@router.get(
    "/substitutions/pending",
    response_model=PendingSubstitutionResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("doctor")),
    ],
)
async def pending_substitutions_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
) -> PendingSubstitutionResponse:
    return await get_pending_substitutions(
        db,
        facility_id=current_user.facility_id,
        doctor_user_id=current_user.id,
    )


@router.get(
    "/substitutions/decided",
    response_model=DecidedSubstitutionResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("doctor")),
    ],
)
async def decided_substitutions_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 10,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> DecidedSubstitutionResponse:
    """The signed-in doctor's own past substitution decisions."""
    return await get_decided_substitutions(
        db,
        facility_id=current_user.facility_id,
        doctor_user_id=current_user.id,
        limit=limit,
        offset=offset,
    )


@router.post(
    "/dispenses/items/{item_id}/approve",
    response_model=DispenseItemOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("doctor")),
    ],
)
async def approve_substitution_endpoint(
    item_id: UUID,
    payload: SubstitutionApprovalRequest,
    current_user: CurrentDbUser,
    db: DbSession,
) -> DispenseItemOut:
    return await approve_substitution(
        db,
        payload,
        item_row_id=item_id,
        approving_user_id=current_user.id,
        facility_id=current_user.facility_id,
    )


@router.get(
    "/mis",
    response_model=PharmacyMisReport,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "hod")),
    ],
)
async def pharmacy_mis_report(
    current_user: CurrentDbUser,
    db: DbSession,
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    expiry_window_days: int = Query(default=30, ge=1, le=365),
) -> PharmacyMisReport:
    return await get_pharmacy_mis_report(
        db,
        facility_id=current_user.facility_id,
        date_from=date_from,
        date_to=date_to,
        expiry_window_days=expiry_window_days,
    )


_CREATE_GRN_ENDPOINT = "POST /pharmacy/grn"
_VERIFY_GRN_ENDPOINT = "POST /pharmacy/grn/{grn_id}/verify"
_CREATE_INDENT_ENDPOINT = "POST /pharmacy/indents"
_APPROVE_INDENT_ENDPOINT = "POST /pharmacy/indents/{indent_id}/approve"
_ISSUE_INDENT_ENDPOINT = "POST /pharmacy/indents/{indent_id}/issue"
_CANCEL_INDENT_ENDPOINT = "POST /pharmacy/indents/{indent_id}/cancel"


class _IndentActionFingerprint(BaseModel):
    """Issuing and cancelling take no body, so the key is bound to the indent instead."""

    indent_id: UUID


_CREATE_ADJUSTMENT_ENDPOINT = "POST /pharmacy/adjustments"
_APPROVE_ADJUSTMENT_ENDPOINT = "POST /pharmacy/adjustments/{adjustment_id}/approve"


@router.post(
    "/grn",
    response_model=GrnOut,
    status_code=201,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def create_grn_endpoint(
    payload: GrnCreate,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> GrnOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(payload)
    existing = await check_idempotency(
        db, idempotency_key, _CREATE_GRN_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await create_grn(
        db, payload, current_user_id=current_user.id, facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _CREATE_GRN_ENDPOINT, 201, response_body, current_user.id
    )
    return result


@router.get(
    "/grn/{grn_id}",
    response_model=GrnOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def get_grn_endpoint(
    grn_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
) -> GrnOut:
    return await get_grn(db, grn_id, facility_id=current_user.facility_id)


@router.patch(
    "/grn/{grn_id}",
    response_model=GrnOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def update_grn_endpoint(
    grn_id: UUID,
    payload: GrnUpdate,
    current_user: CurrentDbUser,
    db: DbSession,
) -> GrnOut:
    return await update_grn(
        db, grn_id, payload, current_user_id=current_user.id, facility_id=current_user.facility_id
    )


@router.delete(
    "/grn/{grn_id}",
    response_model=GrnOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def cancel_grn_endpoint(
    grn_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
) -> GrnOut:
    return await cancel_grn(
        db, grn_id, current_user_id=current_user.id, facility_id=current_user.facility_id
    )


@router.post(
    "/grn/{grn_id}/verify",
    response_model=GrnOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def verify_grn_endpoint(
    grn_id: UUID,
    payload: GrnVerifyRequest,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> GrnOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(payload, grn_id)
    existing = await check_idempotency(
        db, idempotency_key, _VERIFY_GRN_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await verify_grn(
        db, grn_id, payload, current_user_id=current_user.id, facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _VERIFY_GRN_ENDPOINT, 200, response_body, current_user.id
    )
    return result


@router.post(
    "/indents",
    response_model=IndentOut,
    status_code=201,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "hod", "nurse", "doctor")),
    ],
)
async def create_indent_endpoint(
    payload: IndentCreate,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> IndentOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(payload)
    existing = await check_idempotency(
        db, idempotency_key, _CREATE_INDENT_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    enforce_dept = current_user.department_id if is_department_scoped(current_user) else None
    if is_department_scoped(current_user) and enforce_dept is None:
        raise HTTPException(422, "Your HOD account is not linked to a department")
    result = await create_indent(
        db,
        payload,
        current_user_id=current_user.id,
        facility_id=current_user.facility_id,
        enforce_department_id=enforce_dept,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _CREATE_INDENT_ENDPOINT, 201, response_body, current_user.id
    )
    return result


@router.post(
    "/indents/{indent_id}/approve",
    response_model=IndentOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("hod", "admin")),
    ],
)
async def approve_indent_endpoint(
    indent_id: UUID,
    payload: IndentApprovalRequest,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> IndentOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(payload, indent_id)
    existing = await check_idempotency(
        db, idempotency_key, _APPROVE_INDENT_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await approve_indent(
        db, indent_id, payload, current_user_id=current_user.id, facility_id=current_user.facility_id,
        decides_for_any_department="admin" in current_user.roles,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _APPROVE_INDENT_ENDPOINT, 200, response_body, current_user.id
    )
    return result


@router.post(
    "/indents/{indent_id}/issue",
    response_model=IndentOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def issue_indent_endpoint(
    indent_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> IndentOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(_IndentActionFingerprint(indent_id=indent_id))
    existing = await check_idempotency(
        db, idempotency_key, _ISSUE_INDENT_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await issue_indent(
        db, indent_id, current_user_id=current_user.id, facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _ISSUE_INDENT_ENDPOINT, 200, response_body, current_user.id
    )
    return result


@router.post(
    "/indents/{indent_id}/cancel",
    response_model=IndentOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "hod", "nurse", "doctor")),
    ],
)
async def cancel_indent_endpoint(
    indent_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> IndentOut:
    """Take back an indent that nobody has decided yet. Only its requester can."""
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(_IndentActionFingerprint(indent_id=indent_id))
    existing = await check_idempotency(
        db, idempotency_key, _CANCEL_INDENT_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await cancel_indent(
        db, indent_id, current_user_id=current_user.id, facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _CANCEL_INDENT_ENDPOINT, 200, response_body, current_user.id
    )
    return result


@router.get(
    "/inventory/reorder-alerts",
    response_model=ReorderAlertsResponse,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "hod")),
    ],
)
async def reorder_alerts_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
) -> ReorderAlertsResponse:
    return await get_reorder_alerts(db, facility_id=current_user.facility_id)


@router.post(
    "/adjustments",
    response_model=AdjustmentOut,
    status_code=201,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def create_adjustment_endpoint(
    payload: AdjustmentCreate,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> AdjustmentOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(payload)
    existing = await check_idempotency(
        db, idempotency_key, _CREATE_ADJUSTMENT_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await create_adjustment(
        db, payload, current_user_id=current_user.id, facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _CREATE_ADJUSTMENT_ENDPOINT, 201, response_body, current_user.id
    )
    return result


@router.post(
    "/adjustments/{adjustment_id}/approve",
    response_model=AdjustmentOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def approve_adjustment_endpoint(
    adjustment_id: UUID,
    payload: AdjustmentApprovalRequest,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
) -> AdjustmentOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    request_hash = hash_request_body(payload, adjustment_id)
    existing = await check_idempotency(
        db, idempotency_key, _APPROVE_ADJUSTMENT_ENDPOINT, request_hash, current_user.id
    )
    if existing is not None:
        return existing.response_body
    result = await approve_adjustment(
        db, adjustment_id, payload, current_user_id=current_user.id, facility_id=current_user.facility_id,
    )
    response_body = result.model_dump(mode="json")
    await record_idempotent_response(
        db, idempotency_key, _APPROVE_ADJUSTMENT_ENDPOINT, 200, response_body, current_user.id
    )
    return result


@router.get(
    "/adjustment-candidates",
    response_model=ApproverCandidateListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def list_adjustment_candidates_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    search: str | None = Query(
        None, description="Matches full name or username. Case-insensitive, partial."
    ),
    witness: bool = Query(False, description="List who may witness a controlled drug instead."),
) -> ApproverCandidateListOut:
    """First-approver candidates for a stock adjustment.

    The adjustment screen used to call `GET /users` for this, which is gated
    `admin` at the router. A pharmacist therefore got 403 on every keystroke,
    and the screen's `.catch()` turned that into an empty result list — so the
    role that owns maker-checker adjustments was told, silently and wrongly,
    that no colleague by that name exists. A pharmacist needs a name to
    nominate, not the staff directory, so this returns only that.
    """
    return await list_adjustment_candidates(
        db,
        facility_id=current_user.facility_id,
        exclude_user_id=current_user.id,
        search=search,
        witness=witness,
    )


@router.get(
    "/suppliers",
    response_model=SupplierListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def list_suppliers_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    include_inactive: bool = Query(
        False,
        description=(
            "Inactive suppliers are excluded by default. They are kept rather than "
            "deleted so historical GRNs still resolve a name, but offering them in a "
            "picker would let a clerk receive new stock against a supplier the "
            "hospital has stopped buying from."
        ),
    ),
) -> SupplierListOut:
    """Suppliers for this facility.

    `suppliers.facility_id` is a real column, so this scopes directly rather
    than through a join.
    """
    return await list_suppliers(
        db, facility_id=current_user.facility_id, include_inactive=include_inactive
    )


@router.post(
    "/suppliers",
    response_model=SupplierOut,
    status_code=201,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def create_supplier_endpoint(
    payload: SupplierCreate,
    current_user: CurrentDbUser,
    db: DbSession,
) -> SupplierOut:
    """Add a supplier. There was no way to: the purchase-order supplier list was
    empty on every facility and no order could be raised (QA 10 Oct 2026).

    Idempotent by name within the facility (case and spacing ignored), so a
    double click or a retry returns the existing supplier instead of a twin.
    """
    from sqlalchemy import func, select

    from app.inventory.models import Supplier

    name = " ".join(payload.name.split())
    existing = (await db.execute(
        select(Supplier).where(Supplier.facility_id == current_user.facility_id,
                               func.lower(Supplier.name) == name.lower())
    )).scalars().first()
    if existing is not None:
        return SupplierOut.model_validate(existing)
    supplier = Supplier(id=uuid.uuid4(), facility_id=current_user.facility_id, name=name,
                        contact_info=payload.contact_info or None, is_active=True)
    db.add(supplier)
    await db.flush()
    await write_audit_log(
        db, facility_id=current_user.facility_id, action=AuditAction.CREATE, resource_type="suppliers",
        user_id=current_user.id, resource_id=supplier.id, new_value={"name": name},
    )
    return SupplierOut.model_validate(supplier)


@router.get(
    "/stock-locations",
    response_model=StockLocationListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "hod")),
    ],
)
async def list_stock_locations_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
) -> StockLocationListOut:
    """Where stock can physically sit in this facility.

    Verifying a GRN posts every line into one of these, and that choice decides
    which store the quantity becomes available from — `verify_grn` already 404s
    a location belonging to another facility.
    """
    return await list_stock_locations(db, facility_id=current_user.facility_id)


@router.post(
    "/stock-locations",
    response_model=StockLocationOut,
    status_code=201,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def create_stock_location_endpoint(
    payload: StockLocationCreate,
    current_user: CurrentDbUser,
    db: DbSession,
) -> StockLocationOut:
    """Add a store that deliveries can be verified into.

    Nothing created stores: a facility set up without copying one had an empty
    "Verify into store" list, so no goods receipt could ever become stock
    (QA Dec 2026). Idempotent by name within the facility.
    """
    from sqlalchemy import func, select

    from app.inventory.models import StockLocation

    name = " ".join(payload.name.split())
    existing = (await db.execute(
        select(StockLocation).where(StockLocation.facility_id == current_user.facility_id,
                                    func.lower(StockLocation.name) == name.lower())
    )).scalars().first()
    if existing is not None:
        return StockLocationOut.model_validate(existing)
    location = StockLocation(id=uuid.uuid4(), facility_id=current_user.facility_id, name=name,
                             location_type=payload.location_type)
    db.add(location)
    await db.flush()
    await write_audit_log(
        db, facility_id=current_user.facility_id, action=AuditAction.CREATE, resource_type="stock_locations",
        user_id=current_user.id, resource_id=location.id,
        new_value={"name": name, "location_type": payload.location_type},
    )
    return StockLocationOut.model_validate(location)


@router.get(
    "/grn",
    response_model=GrnListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def list_grns_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    status: str | None = Query(None, description="draft | received | verified | cancelled"),
) -> GrnListOut:
    """Goods receipts. Facility-scoped from the token."""
    return await list_grns(db, facility_id=current_user.facility_id, status=status)


@router.get(
    "/indents",
    response_model=IndentListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "hod", "nurse", "doctor")),
    ],
)
async def list_indents_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    status: str | None = Query(None, description="requested | approved | rejected | issued | cancelled"),
) -> IndentListOut:
    """Indents for this facility.

    Same role set as creating one — ward staff who raise indents need to see
    what happened to them, and an HOD cannot approve what they cannot find.
    """
    dept_filter = current_user.department_id if is_department_scoped(current_user) else None
    if is_department_scoped(current_user) and dept_filter is None:
        return IndentListOut(items=[])
    return await list_indents(
        db, facility_id=current_user.facility_id, status=status, department_id=dept_filter
    )


@router.get(
    "/adjustments",
    response_model=AdjustmentListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def list_adjustments_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    status: str | None = Query(None, description="pending | approved | rejected"),
) -> AdjustmentListOut:
    """Stock adjustments. The second approver's worklist."""
    return await list_adjustments(db, facility_id=current_user.facility_id, status=status)


# ---------------- HD-24: PHARMACY STOCK RETURNS ----------------


@router.post(
    "/returns",
    response_model=PharmacyReturnOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def create_return_endpoint(
    payload: PharmacyReturnCreate,
    current_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: ClinicalWriteKey,
) -> PharmacyReturnOut:
    """Process a patient/ward medicine return with quarantine vs resalable disposition."""
    # A retry without a key put the same tablets back on the shelf twice.
    return await clinical_write(
        db, idempotency_key, "POST /pharmacy/returns", payload, current_user, PharmacyReturnOut,
        lambda: create_pharmacy_return(
            db, facility_id=current_user.facility_id, user_id=current_user.id, payload=payload,
        ),
        status=200,
    )


@router.get(
    "/return-wards",
    response_model=list[ReturnWardOut],
    dependencies=[Depends(require_module("pharmacy")), Depends(require_roles("pharmacist", "admin"))],
)
async def list_return_wards_endpoint(current_user: CurrentDbUser, db: DbSession) -> list[ReturnWardOut]:
    """The wards medicine can come back from: names only, no beds or patients."""
    return await list_return_wards(db, facility_id=current_user.facility_id)


@router.get(
    "/wards/{ward_id}/issued-items",
    response_model=WardIssuedItemListOut,
    dependencies=[Depends(require_module("pharmacy")), Depends(require_roles("pharmacist", "admin"))],
)
async def list_ward_issued_items_endpoint(
    ward_id: UUID, current_user: CurrentDbUser, db: DbSession
) -> WardIssuedItemListOut:
    """Stock issued to the ward's department that can still come back."""
    return await list_ward_issued_items(db, facility_id=current_user.facility_id, ward_id=ward_id)


@router.get(
    "/patients/{patient_id}/dispensed-items",
    response_model=PatientDispensedItemListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin")),
    ],
)
async def list_patient_dispensed_items_endpoint(
    patient_id: UUID,
    current_user: CurrentDbUser,
    db: DbSession,
) -> PatientDispensedItemListOut:
    """List medicines dispensed to a patient with remaining returnable quantities."""
    return await list_patient_dispensed_items(
        db,
        facility_id=current_user.facility_id,
        patient_id=patient_id,
    )


@router.get(
    "/returns",
    response_model=PharmacyReturnListOut,
    dependencies=[
        Depends(require_module("pharmacy")),
        Depends(require_roles("pharmacist", "admin", "doctor", "nurse")),
    ],
)
async def list_returns_endpoint(
    current_user: CurrentDbUser,
    db: DbSession,
    disposition: str | None = Query(None, description="resalable | quarantine | damaged | expired"),
    patient_id: UUID | None = Query(None, description="Filter by patient ID"),
) -> PharmacyReturnListOut:
    """List medicine returns for the facility."""
    return await list_pharmacy_returns(
        db,
        facility_id=current_user.facility_id,
        disposition=disposition,
        patient_id=patient_id,
    )
