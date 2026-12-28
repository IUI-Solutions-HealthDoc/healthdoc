"""Resource ownership checks shared by clinical APIs (roles alone are not scope)."""
from uuid import UUID
from datetime import date, datetime
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import DbUser
from app.opd.models import Visit
from app.patients.models import Patient, PatientPortalBinding
from app.users.models import User, Facility


async def facility_code_and_timezone(db: AsyncSession, facility_id: UUID) -> tuple[str, str]:
    """What a printed number needs: the facility's code, and the zone that
    decides which day it is there."""
    row = (await db.execute(
        select(Facility.code, Facility.timezone).where(Facility.id == facility_id)
    )).one_or_none()
    if row is None:
        raise HTTPException(404, "Facility not found")
    return row.code, row.timezone


async def facility_timezone(db: AsyncSession, facility_id: UUID) -> ZoneInfo:
    name = (await db.execute(select(Facility.timezone).where(Facility.id == facility_id))).scalar_one_or_none()
    if not name:
        raise HTTPException(404, "Facility not found")
    return ZoneInfo(name)


async def facility_today(db: AsyncSession, facility_id: UUID) -> date:
    return datetime.now(await facility_timezone(db, facility_id)).date()


async def actor_facility(db: AsyncSession, user_id: UUID) -> UUID:
    facility = (await db.execute(select(User.facility_id).where(
        User.id == user_id, User.is_active.is_(True),
    ))).scalar_one_or_none()
    if facility is None:
        raise HTTPException(403, "Active facility user required")
    return facility


async def require_patient_scope(db: AsyncSession, patient_id: UUID, facility_id: UUID) -> Patient:
    patient = (await db.execute(select(Patient).where(
        Patient.id == patient_id, Patient.facility_id == facility_id,
        Patient.deleted_at.is_(None),
    ))).scalar_one_or_none()
    if patient is None:
        raise HTTPException(404, "Patient not found")
    return patient


async def require_current_patient(
    db: AsyncSession, patient_id: UUID, facility_id: UUID, *, lock: bool = False
) -> None:
    """A chart that new work may be added to: this facility's, not deleted, not merged.

    A merged chart is a pointer to the surviving one. A visit, booking or file
    added to it would sit on a record nobody opens again, so the caller is told
    which chart to use instead."""
    stmt = select(Patient.status, Patient.merged_into_patient_id).where(
        Patient.id == patient_id, Patient.facility_id == facility_id,
        Patient.deleted_at.is_(None),
    )
    if lock:
        stmt = stmt.with_for_update()
    row = (await db.execute(stmt)).one_or_none()
    if row is None:
        raise HTTPException(404, {"code": "patient_not_found", "message": "Patient not found"})
    if row.status == "merged":
        survivor = (await db.execute(select(Patient.id, Patient.uhid, Patient.thid).where(
            Patient.id == row.merged_into_patient_id, Patient.facility_id == facility_id,
        ))).one_or_none()
        number = (survivor.uhid or survivor.thid) if survivor else None
        raise HTTPException(409, {
            "code": "patient_merged",
            "message": f"This record was merged into {number or 'another record'}. Open that record instead.",
            "merged_into_patient_id": str(survivor.id) if survivor else None,
        })


async def require_patient_access(db: AsyncSession, patient_id: UUID, actor: DbUser) -> Patient:
    patient = await require_patient_scope(db, patient_id, actor.facility_id)
    # A patient-role credential never obtains staff access by guessing a UUID,
    # including when an account accidentally carries both role families.
    if "patient" in actor.roles:
        binding = (await db.execute(select(PatientPortalBinding.id).where(
            PatientPortalBinding.user_id == actor.id,
            PatientPortalBinding.patient_id == patient_id,
            PatientPortalBinding.facility_id == actor.facility_id,
            PatientPortalBinding.revoked_at.is_(None),
        ))).scalar_one_or_none()
        if binding is None or patient.status != "active":
            raise HTTPException(404, "Patient not found")
    return patient


async def require_visit_scope(db: AsyncSession, visit_id: UUID | None,
                              patient_id: UUID, facility_id: UUID) -> None:
    if visit_id is None:
        return
    found = (await db.execute(select(Visit.id).where(
        Visit.id == visit_id, Visit.patient_id == patient_id,
        Visit.facility_id == facility_id,
    ))).scalar_one_or_none()
    if found is None:
        raise HTTPException(404, "Visit not found for this patient")
