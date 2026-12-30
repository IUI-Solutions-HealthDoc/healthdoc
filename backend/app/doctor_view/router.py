"""A doctor's own patients: who they saw, what they prescribed and ordered, per day.

The consultation screens are built around one patient at a time, so a doctor
had no way to look back over a day or a week: "whom did I see on Tuesday and
what did I give them". This is that list, with daily counts. A doctor sees only
their own encounters. An administrator may pick any doctor in the facility; a
head of department only a doctor in their own department.
"""

from __future__ import annotations

import uuid
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.patient_brief import patient_briefs
from app.departments.models import Department
from app.opd.models import Diagnosis, Encounter, Visit
from app.orders.models import Order, Prescription, PrescriptionItem
from app.pathology.models import LabOrderItem
from app.radiology.models import RadiologyOrderItem
from app.users.models import Facility, User

router = APIRouter(prefix="/doctor-view", tags=["doctor-view"],
                   dependencies=[Depends(require_roles("doctor", "admin", "hod"))])

_MAX_DAYS = 31
_MAX_ENCOUNTERS = 500


class DoctorOut(BaseModel):
    id: uuid.UUID
    name: str
    designation: str | None
    department: str | None


class MedicineLine(BaseModel):
    medicine_name: str
    dosage: str | None
    frequency: str | None
    duration_days: int | None
    route: str | None
    stopped: bool = False


class DiagnosticLine(BaseModel):
    category: str
    name: str
    status: str
    processing: str
    partner_lab: str | None


class PatientSeen(BaseModel):
    encounter_id: uuid.UUID
    visit_id: uuid.UUID
    seen_at: datetime
    visit_type: str
    visit_number: str
    patient_id: uuid.UUID
    patient_name: str | None
    patient_uhid: str | None
    patient_age_years: int | None
    patient_sex: str | None
    chief_complaint: str | None
    diagnoses: list[str]
    medicines: list[MedicineLine]
    diagnostics: list[DiagnosticLine]


class DayFigures(BaseModel):
    day: date
    patients: int = 0
    opd: int = 0
    ipd: int = 0
    other_visits: int = 0
    prescriptions: int = 0
    medicines: int = 0
    lab_tests: int = 0
    imaging: int = 0
    outsourced: int = 0


class DoctorPatientsOut(BaseModel):
    doctor: DoctorOut
    date_from: date
    date_to: date
    daily: list[DayFigures]
    totals: DayFigures
    patients: list[PatientSeen]
    truncated: bool


async def _doctor_out(db: AsyncSession, user: User) -> DoctorOut:
    dept = await db.get(Department, user.department_id) if user.department_id else None
    return DoctorOut(id=user.id, name=user.full_name, designation=user.designation, department=dept.name if dept else None)


@router.get("/doctors", response_model=list[DoctorOut], dependencies=[Depends(require_roles("admin", "hod"))])
async def list_doctors(current_db_user: CurrentDbUser, db: AsyncSession = Depends(get_db)) -> list[DoctorOut]:
    """Staff who have seen patients here. Roles live in Keycloak, not this
    database, so "a doctor" is someone who has been the provider of an
    encounter, not a guess from a designation."""
    stmt = (
        select(User)
        .where(User.facility_id == current_db_user.facility_id, User.is_active.is_(True),
               User.id.in_(select(Encounter.provider_user_id).where(
                   Encounter.facility_id == current_db_user.facility_id)))
        .order_by(User.full_name)
    )
    if "admin" not in current_db_user.roles:
        stmt = stmt.where(User.department_id == current_db_user.department_id)
    return [await _doctor_out(db, user) for user in (await db.execute(stmt)).scalars().all()]


@router.get("/patients", response_model=DoctorPatientsOut)
async def my_patients(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    date_from: date | None = Query(None),
    date_to: date | None = Query(None),
    doctor_user_id: uuid.UUID | None = Query(None, description="admin/hod only; a doctor always gets their own"),
) -> DoctorPatientsOut:
    roles = set(current_db_user.roles)
    target_id = current_db_user.id
    if doctor_user_id and doctor_user_id != current_db_user.id:
        if not ({"admin", "hod"} & roles):
            raise HTTPException(403, {"code": "own_patients_only", "message": "A doctor sees only their own patients"})
        target_id = doctor_user_id
    target = await db.get(User, target_id)
    # 404 for another facility's doctor, never 403 (no enumeration oracle).
    if target is None or target.facility_id != current_db_user.facility_id:
        raise HTTPException(404, {"code": "doctor_not_found", "message": "Doctor not found"})
    if target_id != current_db_user.id and "admin" not in roles and target.department_id != current_db_user.department_id:
        raise HTTPException(404, {"code": "doctor_not_found", "message": "Doctor not found"})

    facility = await db.get(Facility, current_db_user.facility_id)
    zone = ZoneInfo((facility.timezone if facility else None) or "Asia/Kolkata")
    today = datetime.now(zone).date()
    date_to = date_to or today
    date_from = date_from or date_to
    if date_from > date_to:
        raise HTTPException(422, {"code": "bad_range", "message": "Start date must be on or before end date."})
    if (date_to - date_from).days >= _MAX_DAYS:
        raise HTTPException(422, {"code": "range_too_long", "message": f"At most {_MAX_DAYS} days at a time"})
    start = datetime.combine(date_from, datetime.min.time(), tzinfo=zone)
    end = datetime.combine(date_to + timedelta(days=1), datetime.min.time(), tzinfo=zone)

    seen_at = func.coalesce(Encounter.started_at, Encounter.created_at)
    rows = (await db.execute(
        select(Encounter, Visit, seen_at)
        .join(Visit, Visit.id == Encounter.visit_id)
        .where(Encounter.facility_id == current_db_user.facility_id, Encounter.provider_user_id == target_id,
               seen_at >= start, seen_at < end)
        .order_by(seen_at.desc())
        .limit(_MAX_ENCOUNTERS + 1)
    )).all()
    truncated = len(rows) > _MAX_ENCOUNTERS
    rows = rows[:_MAX_ENCOUNTERS]
    encounter_ids = [enc.id for enc, _, _ in rows]

    diagnoses: dict[uuid.UUID, list[str]] = defaultdict(list)
    medicines: dict[uuid.UUID, list[MedicineLine]] = defaultdict(list)
    prescription_count: dict[uuid.UUID, int] = defaultdict(int)
    diagnostics: dict[uuid.UUID, list[DiagnosticLine]] = defaultdict(list)
    if encounter_ids:
        for enc_id, text, _primary in (await db.execute(
            select(Diagnosis.encounter_id, Diagnosis.diagnosis_text, Diagnosis.is_primary)
            .where(Diagnosis.encounter_id.in_(encounter_ids)).order_by(Diagnosis.is_primary.desc())
        )).all():
            diagnoses[enc_id].append(text)
        for _rx_id, enc_id in (await db.execute(
            select(Prescription.id, Prescription.encounter_id).where(Prescription.encounter_id.in_(encounter_ids))
        )).all():
            prescription_count[enc_id] += 1
        for enc_id, item in (await db.execute(
            select(Prescription.encounter_id, PrescriptionItem)
            .join(PrescriptionItem, PrescriptionItem.prescription_id == Prescription.id)
            .where(Prescription.encounter_id.in_(encounter_ids))
        )).all():
            medicines[enc_id].append(MedicineLine(
                medicine_name=item.medicine_name, dosage=item.dosage, frequency=item.frequency,
                duration_days=item.duration_days, route=item.route, stopped=item.stopped_at is not None,
            ))
        for enc_id, item in (await db.execute(
            select(Order.encounter_id, LabOrderItem).join(LabOrderItem, LabOrderItem.order_id == Order.id)
            .where(Order.encounter_id.in_(encounter_ids))
        )).all():
            diagnostics[enc_id].append(DiagnosticLine(
                category="pathology", name=item.test_name, status=item.status,
                processing=item.processing, partner_lab=item.partner_lab,
            ))
        for enc_id, item in (await db.execute(
            select(Order.encounter_id, RadiologyOrderItem).join(RadiologyOrderItem, RadiologyOrderItem.order_id == Order.id)
            .where(Order.encounter_id.in_(encounter_ids))
        )).all():
            diagnostics[enc_id].append(DiagnosticLine(
                category="radiology", name=item.scan_type, status=item.status,
                processing=item.processing, partner_lab=item.partner_lab,
            ))

    briefs = await patient_briefs(db, (visit.patient_id for _, visit, _ in rows), current_db_user.facility_id)
    days = {date_from + timedelta(days=n): DayFigures(day=date_from + timedelta(days=n))
            for n in range((date_to - date_from).days + 1)}
    patients_per_day: dict[date, set] = defaultdict(set)
    patients: list[PatientSeen] = []
    for enc, visit, when in rows:
        if when.tzinfo is None:  # SQLite hands back naive UTC
            when = when.replace(tzinfo=UTC)
        day = when.astimezone(zone).date()
        figures = days[day]
        patients_per_day[day].add(visit.patient_id)
        # A patient admitted from outpatients keeps that visit, so the ward round
        # and not the visit says that this was inpatient care.
        if visit.visit_type == "ipd" or enc.encounter_type == "ward_round":
            figures.ipd += 1
        elif visit.visit_type == "opd":
            figures.opd += 1
        else:
            figures.other_visits += 1
        figures.prescriptions += prescription_count[enc.id]
        figures.medicines += len(medicines[enc.id])
        for line in diagnostics[enc.id]:
            if line.category == "pathology":
                figures.lab_tests += 1
            else:
                figures.imaging += 1
            if line.processing == "outsourced":
                figures.outsourced += 1
        brief = briefs.get(visit.patient_id)
        patients.append(PatientSeen(
            encounter_id=enc.id, visit_id=visit.id, seen_at=when, visit_type=visit.visit_type, visit_number=visit.visit_number,
            patient_id=visit.patient_id,
            patient_name=brief.patient_name if brief else None,
            patient_uhid=brief.patient_uhid if brief else None,
            patient_age_years=brief.patient_age_years if brief else None,
            patient_sex=brief.patient_sex if brief else None,
            chief_complaint=enc.chief_complaint, diagnoses=diagnoses[enc.id],
            medicines=medicines[enc.id], diagnostics=diagnostics[enc.id],
        ))
    for day, ids in patients_per_day.items():
        days[day].patients = len(ids)

    totals = DayFigures(day=date_to)
    for figures in days.values():
        for field in ("opd", "ipd", "other_visits", "prescriptions", "medicines", "lab_tests", "imaging", "outsourced"):
            setattr(totals, field, getattr(totals, field) + getattr(figures, field))
    totals.patients = len({p.patient_id for p in patients})

    return DoctorPatientsOut(
        doctor=await _doctor_out(db, target), date_from=date_from, date_to=date_to,
        daily=sorted(days.values(), key=lambda d: d.day), totals=totals, patients=patients, truncated=truncated,
    )
