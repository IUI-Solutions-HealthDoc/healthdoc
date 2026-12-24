"""What a Scan-and-Share does at the desk: which chart it opens, and which queue entry.

NHA's M1 cases SHARE_PATIENT_PROFILE_701 and 702 set the rules this module
follows. A returning patient keeps their chart (and Beneficiary ID) even when
they share a different ABHA address; scanning the same counter's QR again keeps
the queue entry they already have; another counter's QR opens a new entry with
a new token. The token is valid for 60 minutes.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, time, timedelta

from fastapi import HTTPException
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.common.patient_scope import facility_timezone, facility_today
from app.integrations.abdm.contracts_v3 import DiscoveryPatient, SharedPatientProfile
from app.integrations.abdm.hip import discovery
from app.integrations.abdm.models import ScanShareTicket
from app.patients.models import Patient
from app.platform.geo import STATE_NAMES

TOKEN_VALID_SECONDS = 60 * 60
#: Still in the queue: waiting for the desk, or already called to it.
_QUEUED = ("active", "checked_in")
_STATE_CODES = {name.casefold(): code for code, name in STATE_NAMES.items()}


def _conflict() -> HTTPException:
    return HTTPException(
        409,
        {
            "code": "abha_identity_conflict",
            "message": "This ABHA is already linked to another patient",
        },
    )


async def lock_facility_shares(db: AsyncSession, facility_id: uuid.UUID) -> None:
    """Take shares for one facility in turn, until this transaction ends.

    Two shares from one patient arriving together would otherwise both find no
    chart and no queue entry, and create two of each. No row exists to lock yet.
    """
    if db.bind.dialect.name == "postgresql":
        await db.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": f"healthdoc-profile-share:{facility_id}"},
        )


def birth_date(shared: SharedPatientProfile):
    """The full date of birth, or None when the ABHA holds only a year."""
    if not (shared.year_of_birth and shared.month_of_birth and shared.day_of_birth):
        return None
    try:
        return datetime(
            int(shared.year_of_birth), int(shared.month_of_birth), int(shared.day_of_birth)
        ).date()
    except ValueError as exc:
        raise HTTPException(
            422,
            {
                "code": "invalid_birth_date",
                "message": "ABDM profile contains an invalid date of birth",
            },
        ) from exc


def abha_number(shared: SharedPatientProfile) -> str | None:
    digits = "".join(ch for ch in shared.abha_number or "" if ch.isdigit())
    if digits and len(digits) != 14:
        raise HTTPException(
            422,
            {
                "code": "invalid_abha_number",
                "message": "ABDM profile contains an invalid ABHA number",
            },
        )
    return digits or None


def address_columns(address: dict[str, str | None] | None) -> dict[str, str | None]:
    """The shared address as chart columns; an unknown state name is left out."""
    if not address:
        return {}
    pincode = address["pincode"] or ""
    return {
        "address_line": address["line"],
        "district": address["district"],
        "state_code": _STATE_CODES.get((address["state"] or "").casefold()),
        "pincode": pincode if pincode.isdigit() and len(pincode) == 6 else None,
    }


async def _live_patient(db: AsyncSession, facility_id: uuid.UUID, *criteria) -> Patient | None:
    return (
        await db.execute(
            select(Patient).where(
                Patient.facility_id == facility_id,
                Patient.deleted_at.is_(None),
                Patient.merged_into_patient_id.is_(None),
                *criteria,
            )
        )
    ).scalar_one_or_none()


async def find_returning_patient(
    db: AsyncSession, *, facility_id: uuid.UUID, shared: SharedPatientProfile, number: str | None
) -> tuple[Patient | None, str | None]:
    """The chart this person already has here, and what identified it."""
    patient = await _live_patient(db, facility_id, Patient.abha_address == shared.abha_address)
    if patient is not None:
        return patient, "abha_address"
    if number is not None:
        patient = await _live_patient(db, facility_id, Patient.abha_number == number)
        if patient is not None:
            return patient, "abha_number"
    mobile = discovery.national_mobile(shared.phone_number)
    if mobile is None:
        return None, None
    # Registered here before without an ABHA. Discovery's rule is reused as it
    # stands: one unambiguous match on mobile, gender, birth year and name.
    identifiers = [{"type": "MOBILE", "value": mobile}]
    if number is not None:
        identifiers.append({"type": "ABHA_NUMBER", "value": number})
    patient, _ = await discovery.match_by_demographics(
        db,
        facility_id=facility_id,
        wire=DiscoveryPatient.model_validate(
            {
                "id": shared.abha_address,
                "name": shared.name,
                "gender": shared.gender,
                "yearOfBirth": shared.year_of_birth,
                "verifiedIdentifiers": identifiers,
            }
        ),
        today=await facility_today(db, facility_id),
    )
    return patient, "demographics" if patient is not None else None


async def refuse_if_held_elsewhere(
    db: AsyncSession, *, patient_id: uuid.UUID | None, facility_id: uuid.UUID,
    abha_address: str, number: str | None,
) -> None:
    """Both identifiers are unique per facility, counting deleted and merged charts."""
    identity = Patient.abha_address == abha_address
    if number is not None:
        identity = identity | (Patient.abha_number == number)
    held = select(Patient.id).where(Patient.facility_id == facility_id, identity)
    if patient_id is not None:
        held = held.where(Patient.id != patient_id)
    if (await db.execute(held.limit(1))).first() is not None:
        raise _conflict()


async def adopt_shared_identity(
    db: AsyncSession, patient: Patient, *, shared: SharedPatientProfile, number: str | None,
    matched_by: str, actor_id: uuid.UUID,
) -> None:
    """Record the shared ABHA on the chart it belongs to (702, step 2)."""
    new_number = number if patient.abha_number is None else None
    if patient.abha_address == shared.abha_address and new_number is None:
        return
    await refuse_if_held_elsewhere(
        db, patient_id=patient.id, facility_id=patient.facility_id,
        abha_address=shared.abha_address, number=new_number,
    )
    replaced = patient.abha_address is not None and patient.abha_address != shared.abha_address
    patient.abha_address = shared.abha_address
    if new_number is not None:
        patient.abha_number = new_number
    if patient.abha_linked_at is None:
        patient.abha_linked_at = datetime.now(UTC)
    patient.updated_by = actor_id
    await db.flush()
    await write_audit_log(
        db,
        facility_id=patient.facility_id,
        action=AuditAction.UPDATE,
        resource_type="patients",
        resource_id=patient.id,
        user_id=actor_id,
        patient_id=patient.id,
        new_value={
            "abha_bound_via": "scan_and_share",
            "matched_by": matched_by,
            "abha_address_replaced": replaced,
            "abha_number_recorded": new_number is not None,
        },
    )


async def day_start(db: AsyncSession, facility_id: uuid.UUID) -> datetime:
    """When this facility's day began. Token numbers start again at 1 from here."""
    zone = await facility_timezone(db, facility_id)
    today = datetime.now(zone).date()
    return datetime.combine(today, time.min, tzinfo=zone).astimezone(UTC)


async def queue_entry(
    db: AsyncSession, *, patient: Patient, abha_address: str, context: str, profile: dict
) -> ScanShareTicket:
    """The patient's entry in this counter's queue, opening one only if there is none."""
    now = datetime.now(UTC)
    waiting = (
        await db.execute(
            select(ScanShareTicket)
            .where(
                ScanShareTicket.facility_id == patient.facility_id,
                ScanShareTicket.patient_id == patient.id,
                ScanShareTicket.status.in_(_QUEUED),
                ScanShareTicket.expires_at > now,
            )
            .order_by(ScanShareTicket.created_at.desc())
        )
    ).scalars().all()
    # `context` is the counter's code inside its QR. Entries from before it was
    # stored have none, and are not claimed for a counter they may not belong to.
    current = next((t for t in waiting if (t.profile_data or {}).get("context") == context), None)
    if current is not None:
        current.abha_address = abha_address
        current.profile_data = {**profile, "context": context}
        if current.status == "active":
            current.expires_at = now + timedelta(seconds=TOKEN_VALID_SECONDS)
        await db.flush()
        return current

    # One number line per facility and day, not one per counter: two counters
    # both calling "7" is the mix-up a token exists to prevent. It used to be the
    # patient's UHID sequence, the same at every counter and on every visit.
    issued = await db.scalar(
        select(func.count(ScanShareTicket.id)).where(
            ScanShareTicket.facility_id == patient.facility_id,
            ScanShareTicket.created_at >= await day_start(db, patient.facility_id),
        )
    )
    ticket = ScanShareTicket(
        id=uuid.uuid4(),
        facility_id=patient.facility_id,
        token_number=str((issued or 0) + 1),
        abha_address=abha_address,
        profile_data={**profile, "context": context},
        status="active",
        counter=None,
        patient_id=patient.id,
        created_at=now,
        expires_at=now + timedelta(seconds=TOKEN_VALID_SECONDS),
    )
    db.add(ticket)
    await db.flush()
    return ticket


def seconds_left(ticket: ScanShareTicket) -> int:
    expires = ticket.expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=UTC)
    # Rounded, so a token issued a moment ago is acknowledged as 3600, not 3599.
    return max(round((expires - datetime.now(UTC)).total_seconds()), 1)
