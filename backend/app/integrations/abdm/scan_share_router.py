"""ABDM M1 Scan-and-Share reception tickets; check-in does not create an OPD visit."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.deps import select_acting_role
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.idempotency import (
    RequiredIdempotencyKey,
    check_idempotency,
    hash_request_body,
    record_idempotent_response,
)
from app.common.patient_scope import require_patient_access
from app.common.reception_counters import checked_counter, uses_counters
from app.consent.models import DataAccessLog
from app.integrations.abdm.models import ScanShareTicket
from app.integrations.abdm.profile_share import day_start
from app.patients.models import Patient
from app.patients.service import mask_mobile


async def _staff_only(current_user: CurrentDbUser) -> None:
    # Unbound profile tickets can contain PII too. A mixed patient/staff token
    # must not bypass patient binding by selecting one of those tickets.
    if "patient" in current_user.roles:
        raise HTTPException(403, "A staff-only reception session is required")


router = APIRouter(
    prefix="/abdm/scan-share",
    tags=["abdm-scan-share"],
    dependencies=[Depends(require_roles("receptionist", "admin")), Depends(_staff_only)],
)
DbSession = Annotated[AsyncSession, Depends(get_db)]


#: What the desk needs from a shared profile to greet the person and match them
#: to a chart. The rest (address, contact details, the full ABHA number) stays on
#: the ticket; the patient's own record is where a cleared role reads it.
_DESK_PROFILE_FIELDS = ("full_name", "gender", "birth_date", "context")


class ScanShareTicketItem(BaseModel):
    id: uuid.UUID
    token_number: str
    abha_address: str
    status: str
    counter: str | None = None
    patient_id: uuid.UUID | None = None
    patient_uhid: str | None = None
    # An emergency patient has this until their identity is confirmed.
    patient_thid: str | None = None
    patient_name: str | None = None
    mobile: str | None = None
    abha_number: str | None = None
    profile_data: dict[str, Any]
    expires_at: datetime
    created_at: datetime
    checked_in_at: datetime | None = None


class ScanShareCheckInPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    counter: str | None = Field(
        default=None, max_length=50, description="One of the hospital's counters; none if it uses none")


class ScanShareCheckInResponse(BaseModel):
    ticket_id: uuid.UUID
    token_number: str
    counter: str | None
    patient_id: uuid.UUID | None
    patient_uhid: str | None
    patient_name: str | None
    abha_address: str
    check_in_time: datetime | None
    slip_barcode_data: str


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _mask_abha(number: str | None) -> str | None:
    digits = "".join(char for char in number or "" if char.isdigit())
    return f"xx-xxxx-xxxx-{digits[-4:]}" if len(digits) == 14 else None


def _status(ticket: ScanShareTicket) -> str:
    if ticket.status == "active" and _utc(ticket.expires_at) <= datetime.now(UTC):
        return "expired"
    return ticket.status


def _item(ticket: ScanShareTicket, patient: Patient | None) -> ScanShareTicketItem:
    return ScanShareTicketItem(
        id=ticket.id, token_number=ticket.token_number, abha_address=ticket.abha_address,
        status=_status(ticket), counter=ticket.counter, patient_id=ticket.patient_id,
        patient_uhid=patient.uhid if patient else None,
        patient_thid=patient.thid if patient else None,
        patient_name=patient.full_name if patient else None,
        mobile=mask_mobile(patient.mobile) if patient else None,
        abha_number=_mask_abha(patient.abha_number) if patient else None,
        profile_data={
            field: (ticket.profile_data or {})[field]
            for field in _DESK_PROFILE_FIELDS
            if field in (ticket.profile_data or {})
        },
        expires_at=_utc(ticket.expires_at),
        created_at=_utc(ticket.created_at),
        checked_in_at=_utc(ticket.checked_in_at) if ticket.checked_in_at else None,
    )


async def _resolve_ticket(db, current_user, reference: str, *, lock: bool = False):
    """UUID identifies one ticket; a reused human token must never pick a patient."""
    try:
        ticket_id = uuid.UUID(reference)
    except ValueError:
        # Numbers start again each day, so a typed one means today's ticket.
        criterion = and_(
            ScanShareTicket.token_number == reference,
            ScanShareTicket.created_at >= await day_start(db, current_user.facility_id),
        )
    else:
        criterion = ScanShareTicket.id == ticket_id
    stmt = select(ScanShareTicket).where(
        ScanShareTicket.facility_id == current_user.facility_id, criterion,
    ).limit(2)
    if lock:
        stmt = stmt.with_for_update().execution_options(populate_existing=True)
    tickets = (await db.execute(stmt)).scalars().all()
    if not tickets:
        raise HTTPException(404, {"code": "ticket_not_found", "message": "Reception ticket not found"})
    if len(tickets) != 1:
        raise HTTPException(409, {
            "code": "ticket_ambiguous",
            "message": "This token has multiple tickets. Select the correct patient from the queue.",
        })
    ticket = tickets[0]
    patient = (
        await require_patient_access(db, ticket.patient_id, current_user)
        if ticket.patient_id else None
    )
    return ticket, patient


@router.get("/tickets", response_model=list[ScanShareTicketItem])
async def list_scan_share_tickets(
    current_user: CurrentDbUser,
    db: DbSession,
    status: Annotated[Literal["active", "checked_in", "expired", "all"], Query()] = "active",
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> list[ScanShareTicketItem]:
    now = datetime.now(UTC)
    stmt = (
        select(ScanShareTicket, Patient)
        .outerjoin(Patient, and_(
            Patient.id == ScanShareTicket.patient_id,
            Patient.facility_id == current_user.facility_id,
            Patient.deleted_at.is_(None),
        ))
        .where(
            ScanShareTicket.facility_id == current_user.facility_id,
            or_(ScanShareTicket.patient_id.is_(None), Patient.id.is_not(None)),
        )
    )
    if status == "active":
        stmt = stmt.where(ScanShareTicket.status == "active", ScanShareTicket.expires_at > now)
    elif status == "expired":
        stmt = stmt.where(or_(
            ScanShareTicket.status == "expired",
            and_(ScanShareTicket.status == "active", ScanShareTicket.expires_at <= now),
        ))
    elif status != "all":
        stmt = stmt.where(ScanShareTicket.status == status)
    rows = (await db.execute(stmt.order_by(ScanShareTicket.created_at.desc()).limit(limit))).all()
    # Enforce patient-role self binding even for accidental mixed staff roles.
    for ticket, patient in rows:
        if patient is not None:
            await require_patient_access(db, patient.id, current_user)
    return [_item(ticket, patient) for ticket, patient in rows]


@router.get("/tickets/{token_number}", response_model=ScanShareTicketItem)
async def get_scan_share_ticket(
    token_number: str, current_user: CurrentDbUser, db: DbSession,
) -> ScanShareTicketItem:
    ticket, patient = await _resolve_ticket(db, current_user, token_number)
    if patient is not None:
        # Opening one ticket shows that person's demographics, so it belongs in
        # the register of who looked at whom. The list carries a queue, not a
        # record someone chose to open.
        db.add(DataAccessLog(
            user_id=current_user.id,
            role=select_acting_role(current_user.roles),
            resource_type="scan_share_tickets",
            resource_id=ticket.id,
            patient_id=patient.id,
            purpose_code="front_desk_check_in",
            access_channel="api",
            emergency_access=False,
            consent_required=False,
        ))
        await db.flush()
    return _item(ticket, patient)


@router.post("/tickets/{token_number}/check-in", response_model=ScanShareCheckInResponse)
async def check_in_scan_share_ticket(
    token_number: str, payload: ScanShareCheckInPayload,
    current_user: CurrentDbUser, db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> ScanShareCheckInResponse:
    # The ticket is resolved before a stored answer is returned, so an account
    # moved to another facility cannot read its old desk's check-in. The row lock
    # still means that a second key cannot move counters or refresh the time.
    ticket, patient = await _resolve_ticket(db, current_user, token_number, lock=True)
    endpoint = "POST /abdm/scan-share/tickets/check-in"
    cached = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(payload, ticket.id), current_user.id
    )
    if cached is not None:
        return ScanShareCheckInResponse.model_validate(cached.response_body)
    if ticket.status == "checked_in":
        if ticket.counter != payload.counter:
            raise HTTPException(409, {
                "code": "ticket_already_checked_in", "message": "Ticket already checked in at another counter",
            })
    elif _status(ticket) == "expired":
        raise HTTPException(409, {"code": "ticket_expired", "message": "Reception ticket has expired"})
    elif ticket.status != "active":
        raise HTTPException(409, {"code": "ticket_not_active", "message": "Reception ticket is not active"})
    else:
        counter = await checked_counter(db, current_user.facility_id, payload.counter)
        if counter is None and await uses_counters(db, current_user.facility_id):
            raise HTTPException(422, {
                "code": "counter_required", "message": "Choose your counter at the top, then check in again.",
            })
        ticket.status = "checked_in"
        ticket.counter = counter
        ticket.checked_in_at = datetime.now(UTC)
        await db.flush()
    result = ScanShareCheckInResponse(
        ticket_id=ticket.id, token_number=ticket.token_number, counter=ticket.counter,
        patient_id=ticket.patient_id, patient_uhid=patient.uhid if patient else None,
        patient_name=patient.full_name if patient else None, abha_address=ticket.abha_address,
        check_in_time=_utc(ticket.checked_in_at) if ticket.checked_in_at else None,
        # Opaque local reference only: never put ABHA, demographics or contact data in a barcode.
        slip_barcode_data=str(ticket.id),
    )
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, result.model_dump(mode="json"), current_user.id
    )
    return result
