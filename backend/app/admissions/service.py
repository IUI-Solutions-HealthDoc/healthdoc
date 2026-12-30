"""backend/app/admissions/service.py -- #216 (B3-W5-01): IPD admission
and transfers. Discharge + FHIR stub land in a follow-up PR stacked on
this one (kept out here to stay under the team's PR-size guideline).

Audit: manual write_audit_log() calls, not the __audit_resource_type__
auto-audit path -- admissions/beds have no facility_id column of their
own (matches §3; adding one would be a migration this PR doesn't
need), so facility_id is resolved from the visit and passed explicitly,
same reason app/pathology and app/radiology do it manually.
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime
from zoneinfo import ZoneInfo
from uuid import UUID

from sqlalchemy import ColumnElement, and_, case, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.admissions import discharge_papers
from app.admissions.models import (
    Admission,
    AdmissionChecklistTask,
    Bed,
    ClinicalDisposition,
    Discharge,
    DischargeNotification,
    PatientMovementLog,
    Ward,
)
from app.audit.service import write_audit_log

# Reused from billing.service rather than duplicated -- pure auth/identity
# helper (keycloak_sub -> users.id), not billing-specific. Candidate for
# a shared module (app/common/ or app/auth/) in a future cleanup PR.
from app.billing.service import resolve_actor_user_id as resolve_actor_user_id
from app.integrations.abdm.fhir import service as fhir_service
from app.opd.models import Visit
from app.patients.models import Patient
from app.wards.scope import natural_bed_sort_key


class VisitNotFound(Exception):
    def __init__(self, visit_id: UUID):
        self.visit_id = visit_id


class BedNotFound(Exception):
    def __init__(self, bed_id: UUID):
        self.bed_id = bed_id


class BedNotAvailable(Exception):
    def __init__(self, bed_id: UUID):
        self.bed_id = bed_id


class WardNotFound(Exception):
    def __init__(self, ward_id: UUID):
        self.ward_id = ward_id


class AdmissionNotFound(Exception):
    def __init__(self, admission_id: UUID):
        self.admission_id = admission_id


class DischargeBeforeAdmission(Exception):
    """A discharge dated before its admission: the stay it describes cannot
    have happened, and its discharge summary would be shared with that period."""


class AdmissionNotActive(Exception):
    """Raised on transfer of an admission whose status is already
    something other than 'admitted' -- discharged, transferred out,
    deceased, absconded. All terminal; none can be transferred again."""

    def __init__(self, admission_id: UUID, current_status: str):
        self.admission_id = admission_id
        self.current_status = current_status


class TransferDestinationRequired(Exception):
    """Mirrors ck_discharges_transfer_destination (0034): discharge_type
    'transferred' needs a destination_facility_id or _name. Checked here
    too so the API returns a clean 422/409 instead of surfacing a raw
    Postgres CHECK-constraint error."""


class ClinicalDispositionNotFound(Exception):
    def __init__(self, disposition_id: UUID):
        self.disposition_id = disposition_id


class DispositionConflict(Exception):
    """Raised when a pending disposition of the same type already exists for
    this visit (or patient for admit) — mapped to HTTP 409 Conflict."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class ChecklistTaskNotFound(Exception):
    def __init__(self, task_id: UUID):
        self.task_id = task_id


class ChecklistTaskBlocked(Exception):
    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message


class DischargeRefused(Exception):
    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message


class ChecklistSkipReasonRequired(Exception):
    pass


DISPOSITION_TYPES = ("admit", "discharge", "transfer", "follow_up")
DISPOSITION_PRIORITIES = ("routine", "urgent", "emergency")
# The two decisions that end an inpatient stay here.
LEAVING_DISPOSITIONS = ("discharge", "transfer")


class DispositionInvalid(Exception):
    """A disposition missing what the receiving desk needs; `message` reaches the screen."""

    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message


class AdmissionRefused(Exception):
    """An admission the ward rules refuse; `message` reaches the screen."""

    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message


CLOSED_VISIT_STATUSES = ("completed", "cancelled", "closed", "lwbs", "discharged")


def _patient_age_years(patient: Patient | None) -> int | None:
    if patient is None:
        return None
    if patient.age_years is not None:
        return patient.age_years
    if patient.dob is not None:
        today = datetime.now(UTC).date()
        return today.year - patient.dob.year - ((today.month, today.day) < (patient.dob.month, patient.dob.day))
    return None


def _check_ward_eligibility(
    ward: Ward,
    patient: Patient | None,
    *,
    exc_cls: type[AdmissionRefused] | type[DispositionInvalid],
) -> None:
    """Enforce configured ward age & sex restrictions (HOD Bug 6)."""
    if patient is None:
        return
    age = _patient_age_years(patient)
    if ward.min_age_years is not None and age is not None and age < ward.min_age_years:
        raise exc_cls(
            "ward_age_ineligible",
            f"{ward.name} accepts patients aged {ward.min_age_years} years and above "
            f"(patient is {age} yrs). Choose a Paediatric or age-eligible ward.",
        )
    if ward.max_age_years is not None and age is not None and age > ward.max_age_years:
        raise exc_cls(
            "ward_age_ineligible",
            f"{ward.name} accepts patients up to {ward.max_age_years} years old "
            f"(patient is {age} yrs). Choose an age-eligible ward.",
        )
    if (
        ward.allowed_sex
        and ward.allowed_sex.lower() != "any"
        and patient.sex
        and patient.sex.lower() != ward.allowed_sex.lower()
    ):
        raise exc_cls(
            "ward_sex_ineligible",
            f"{ward.name} is designated for {ward.allowed_sex} patients.",
        )


async def find_admittable_visits(
    db: AsyncSession, *, facility_id: UUID, q: str, limit: int = 20, include_admitted: bool = False,
) -> list[dict]:
    """Open visits a ward can admit, found by UHID, THID, mobile, visit number or name.

    The Admit form offered only "paste Visit UUID", so an emergency patient
    was admitted with an id copied out of a network response (QA 16 Oct 2026).
    """
    from app.common.search import escape_like
    from app.patients.schemas import mobile_in_search

    term = q.strip()
    if len(term) < 2:
        return []
    like = f"%{escape_like(term)}%"
    mobile = mobile_in_search(term)
    admitted = select(Admission.patient_id).where(Admission.status == "admitted")
    conditions = [Visit.facility_id == facility_id, Visit.status.notin_(CLOSED_VISIT_STATUSES)]
    if not include_admitted:
        conditions.append(Visit.patient_id.notin_(admitted))
    rows = await db.execute(
        select(Visit, Patient)
        .join(Patient, Patient.id == Visit.patient_id)
        .where(
            *conditions,
            or_(
                Patient.uhid.ilike(like, escape="\\"),
                Patient.thid.ilike(like, escape="\\"),
                Visit.visit_number.ilike(like, escape="\\"),
                Patient.full_name.ilike(like, escape="\\"),
                *([Patient.mobile == mobile] if mobile else []),
            ),
        )
        .order_by(Visit.created_at.desc())
        .limit(limit)
    )
    today = datetime.now(UTC).date()
    out = []
    pairs = rows.all()
    admissions_by_visit: dict = {}
    if include_admitted and pairs:
        admissions_by_visit = {
            a.visit_id: a.id
            for a in (
                await db.execute(
                    select(Admission).where(
                        Admission.visit_id.in_([v.id for v, _ in pairs]), Admission.status == "admitted",
                    )
                )
            ).scalars()
        }
    for visit, patient in pairs:
        age = patient.age_years
        if age is None and patient.dob:
            age = today.year - patient.dob.year - ((today.month, today.day) < (patient.dob.month, patient.dob.day))
        out.append({
            "visit_id": visit.id,
            "visit_number": visit.visit_number,
            "visit_type": visit.visit_type,
            "visit_date": visit.visit_date,
            "patient_id": patient.id,
            "patient_name": patient.full_name,
            "patient_identifier": patient.uhid or patient.thid,
            "patient_age": age,
            "patient_sex": patient.sex,
            "admission_id": admissions_by_visit.get(visit.id),
        })
    return out


async def describe_admissions(db: AsyncSession, admissions: list[Admission]) -> list[dict]:
    """Admission rows with the names a person reads instead of UUIDs.

    Discharge listed admissions as "02419357-… — Bed 1", which invites
    discharging the wrong patient (QA 16 Oct 2026).
    """
    if not admissions:
        return []
    patient_ids = {a.patient_id for a in admissions}
    visit_ids = {a.visit_id for a in admissions}
    bed_ids = {a.bed_id for a in admissions}
    ward_ids = {a.ward_id for a in admissions}
    patients = {p.id: p for p in (await db.execute(select(Patient).where(Patient.id.in_(patient_ids)))).scalars()}
    visits = {v.id: v for v in (await db.execute(select(Visit).where(Visit.id.in_(visit_ids)))).scalars()}
    beds = {b.id: b for b in (await db.execute(select(Bed).where(Bed.id.in_(bed_ids)))).scalars()}
    wards = {w.id: w for w in (await db.execute(select(Ward).where(Ward.id.in_(ward_ids)))).scalars()}
    out = []
    for a in admissions:
        patient, visit, bed, ward = patients.get(a.patient_id), visits.get(a.visit_id), beds.get(a.bed_id), wards.get(a.ward_id)
        out.append({
            "id": a.id, "visit_id": a.visit_id, "patient_id": a.patient_id, "ward_id": a.ward_id,
            "bed_id": a.bed_id, "admitted_at": a.admitted_at, "reason": a.reason, "status": a.status,
            "patient_name": patient.full_name if patient else None,
            "patient_identifier": (patient.uhid or patient.thid) if patient else None,
            "patient_age": _patient_age_years(patient),
            "patient_sex": patient.sex if patient else None,
            "visit_number": visit.visit_number if visit else None,
            "ward_name": ward.name if ward else None,
            "ward_name_hi": ward.name_hi if ward else None,
            "bed_number": bed.bed_number if bed else None,
        })
    return out


_DISCHARGE_NOTIFICATION_TARGETS = ("pharmacy", "billing", "nursing", "lab", "radiology", "patient")


async def admit_patient(
    db: AsyncSession,
    visit_id: UUID,
    ward_id: UUID,
    bed_id: UUID,
    created_by: UUID,
    reason: str | None = None,
    admitted_at: datetime | None = None,
    facility_id: UUID | None = None,
) -> Admission:
    visit = await db.get(Visit, visit_id)
    if visit is None or (facility_id is not None and visit.facility_id != facility_id):
        raise VisitNotFound(visit_id)
    if visit.status in CLOSED_VISIT_STATUSES:
        raise AdmissionRefused("visit_closed", "This visit is closed. Start a new visit to admit the patient.")
    already = (
        await db.execute(
            select(Admission.id).where(
                Admission.patient_id == visit.patient_id, Admission.status == "admitted",
            )
        )
    ).first()
    if already is not None:
        raise AdmissionRefused(
            "already_admitted", "This patient is already admitted. Use Ward transfer to move them.",
        )

    ward = await db.get(Ward, ward_id)
    if ward is None or (facility_id is not None and ward.facility_id != facility_id):
        raise WardNotFound(ward_id)

    patient = await db.get(Patient, visit.patient_id)
    _check_ward_eligibility(ward, patient, exc_cls=AdmissionRefused)

    bed_res = await db.execute(
        select(Bed).where(Bed.id == bed_id).with_for_update()
    )
    bed = bed_res.scalar_one_or_none()
    if bed is None or bed.ward_id != ward_id:
        raise BedNotFound(bed_id)
    if bed.status not in ("vacant", "reserved"):
        raise BedNotAvailable(bed_id)

    admission = Admission(
        id=uuid.uuid4(), visit_id=visit_id, patient_id=visit.patient_id, ward_id=ward_id, bed_id=bed_id,
        admitted_at=admitted_at or datetime.now(UTC), reason=reason, status="admitted",
        created_by=created_by,
    )
    db.add(admission)
    bed.status = "occupied"
    if visit.department_id is None:
        # A patient admitted without an OPD queue has no department on the visit,
        # so department figures lost them; the ward's is where they are treated.
        visit.department_id = ward.department_id

    # HD-13: Auto-update any matching pending admission dispositions for this visit or patient
    disposition_res = await db.execute(
        select(ClinicalDisposition).where(
            ClinicalDisposition.facility_id == visit.facility_id,
            or_(
                ClinicalDisposition.visit_id == visit_id,
                ClinicalDisposition.patient_id == visit.patient_id,
            ),
            ClinicalDisposition.disposition_type == "admit",
            ClinicalDisposition.status == "pending",
        )
    )
    for disp in disposition_res.scalars().all():
        disp.status = "admitted"
        disp.updated_by = created_by

    # HD-16: Auto-seed standard admission checklist tasks
    standard_tasks = [
        ("id_wristband", "Verify patient identity & apply ID wristband", "identification", True),
        ("baseline_vitals", "Record baseline vital signs", "clinical", True),
        ("allergy_diet", "Confirm allergies, adverse reactions & dietary restrictions", "safety", True),
        ("med_reconciliation", "Medication reconciliation with current prescriptions", "pharmacy", True),
        ("fall_safety_risk", "Assess fall risk (Morse) and pressure injury risk", "safety", True),
        ("ward_orientation", "Ward orientation, nurse call-bell instruction & visiting guidance", "orientation", False),
    ]
    for task_code, title, category, is_mandatory in standard_tasks:
        db.add(AdmissionChecklistTask(
            id=uuid.uuid4(),
            admission_id=admission.id,
            facility_id=visit.facility_id,
            task_code=task_code,
            title=title,
            category=category,
            is_mandatory=is_mandatory,
            status="pending",
        ))

    try:
        await db.flush()
    except IntegrityError as e:
        if getattr(e.orig, "sqlstate", None) == "23505":
            raise BedNotAvailable(bed_id)
        raise

    await write_audit_log(
        db, facility_id=visit.facility_id, action="create", resource_type="admissions",
        resource_id=admission.id, user_id=created_by, patient_id=visit.patient_id, visit_id=visit_id,
        new_value={"ward_id": str(ward_id), "bed_id": str(bed_id), "status": "admitted"},
    )
    return admission


async def transfer_patient(
    db: AsyncSession,
    admission: Admission,
    to_ward_id: UUID,
    to_bed_id: UUID,
    moved_by: UUID,
    reason: str | None = None,
    facility_id: UUID | None = None,
) -> Admission:
    # Row-lock the admission
    adm_res = await db.execute(
        select(Admission).where(Admission.id == admission.id).with_for_update()
    )
    locked_adm = adm_res.scalar_one_or_none()
    if locked_adm is None:
        raise AdmissionNotFound(admission.id)
    if locked_adm.status != "admitted":
        raise AdmissionNotActive(locked_adm.id, locked_adm.status)

    to_ward = await db.get(Ward, to_ward_id)
    if to_ward is None or (facility_id is not None and to_ward.facility_id != facility_id):
        raise WardNotFound(to_ward_id)

    patient = await db.get(Patient, locked_adm.patient_id)
    _check_ward_eligibility(to_ward, patient, exc_cls=AdmissionRefused)

    # Row-lock target bed
    to_bed_res = await db.execute(
        select(Bed).where(Bed.id == to_bed_id).with_for_update()
    )
    to_bed = to_bed_res.scalar_one_or_none()
    if to_bed is None or to_bed.ward_id != to_ward_id:
        raise BedNotFound(to_bed_id)
    if to_bed.status not in ("vacant", "reserved"):
        raise BedNotAvailable(to_bed_id)

    old_ward_id, old_bed_id = locked_adm.ward_id, locked_adm.bed_id
    # Row-lock old bed
    old_bed_res = await db.execute(
        select(Bed).where(Bed.id == old_bed_id).with_for_update()
    )
    old_bed = old_bed_res.scalar_one_or_none()

    db.add(PatientMovementLog(
        id=uuid.uuid4(), admission_id=locked_adm.id, from_ward_id=old_ward_id, from_bed_id=old_bed_id,
        to_ward_id=to_ward_id, to_bed_id=to_bed_id, moved_at=datetime.now(UTC),
        reason=reason, moved_by=moved_by,
    ))

    to_bed.status = "occupied"
    if old_bed is not None:
        # The bed the patient left is dirty: it goes to housekeeping, not back
        # to the vacant pool, until someone records it clean.
        from app.housekeeping.service import request_bed_turnover

        await request_bed_turnover(db, bed=old_bed, admission_id=locked_adm.id, source="transfer")
    locked_adm.ward_id = to_ward_id
    locked_adm.bed_id = to_bed_id
    locked_adm.updated_by = moved_by

    try:
        await db.flush()
    except IntegrityError as e:
        if getattr(e.orig, "sqlstate", None) == "23505":
            raise BedNotAvailable(to_bed_id)
        raise

    visit = await db.get(Visit, locked_adm.visit_id)
    await write_audit_log(
        db, facility_id=visit.facility_id, action="transfer", resource_type="admissions",
        resource_id=locked_adm.id, user_id=moved_by, patient_id=locked_adm.patient_id, visit_id=locked_adm.visit_id,
        old_value={"ward_id": str(old_ward_id), "bed_id": str(old_bed_id)},
        new_value={"ward_id": str(to_ward_id), "bed_id": str(to_bed_id)},
    )
    return locked_adm


async def get_admission(
    db: AsyncSession,
    admission_id: UUID,
    facility_id: UUID | None = None,
    ward_clause: ColumnElement[bool] | None = None,
) -> Admission | None:
    if facility_id is None and ward_clause is None:
        return await db.get(Admission, admission_id)
    query = (
        select(Admission)
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Admission.id == admission_id)
    )
    if facility_id is not None:
        query = query.where(Ward.facility_id == facility_id)
    if ward_clause is not None:
        query = query.where(ward_clause)
    result = await db.execute(query)
    return result.scalar_one_or_none()


async def list_admissions(
    db: AsyncSession,
    *,
    facility_id: UUID,
    admission_status: str | None = None,
    ward_clause: ColumnElement[bool] | None = None,
) -> list[Admission]:
    """Facility-scoped IPD list used by the live dashboard."""
    query = (
        select(Admission)
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id == facility_id)
        .order_by(Admission.admitted_at.desc())
    )
    if ward_clause is not None:
        query = query.where(ward_clause)
    if admission_status is not None:
        query = query.where(Admission.status == admission_status)
    rows = await db.execute(query)
    return list(rows.scalars().all())


async def list_discharges(
    db: AsyncSession,
    *,
    facility_id: UUID,
    ward_clause: ColumnElement[bool] | None = None,
) -> list[tuple[Discharge, str, str | None, str, str]]:
    """Facility-scoped discharges with patient, ward and bed, newest first."""
    query = (
        select(Discharge, Patient.full_name, func.coalesce(Patient.uhid, Patient.thid), Ward.name, Bed.bed_number)
        .join(Admission, Admission.id == Discharge.admission_id)
        .join(Patient, Patient.id == Admission.patient_id)
        .join(Ward, Ward.id == Admission.ward_id)
        .join(Bed, Bed.id == Admission.bed_id)
        .where(Ward.facility_id == facility_id)
        .order_by(Discharge.discharged_at.desc())
    )
    if ward_clause is not None:
        query = query.where(ward_clause)
    return [tuple(row) for row in (await db.execute(query)).all()]


async def discharge_patient(
    db: AsyncSession,
    admission: Admission,
    discharge_type: str,
    created_by: UUID,
    discharge_summary: str | None = None,
    follow_up_date=None,
    destination_facility_id: UUID | None = None,
    destination_facility_name: str | None = None,
    discharged_at: datetime | None = None,
    acknowledge_incomplete_checklist: bool = False,
    needs_doctor_decision: bool = False,
    acknowledge_no_doctor_decision: bool = False,
) -> Discharge:
    if admission.status != "admitted":
        raise AdmissionNotActive(admission.id, admission.status)
    # The ward's calendar day, not UTC's.
    when = (discharged_at or datetime.now(UTC)).astimezone(ZoneInfo("Asia/Kolkata"))
    if follow_up_date is not None and follow_up_date < when.date():
        raise DischargeRefused("follow_up_in_past", "The follow-up date must be on or after the discharge date.")

    if discharge_type == "transferred" and not (destination_facility_id or destination_facility_name):
        raise TransferDestinationRequired()
    admitted_at = admission.admitted_at
    if admitted_at is not None and admitted_at.tzinfo is None:
        admitted_at = admitted_at.replace(tzinfo=UTC)
    if discharged_at is not None and admitted_at is not None and discharged_at < admitted_at:
        raise DischargeBeforeAdmission()
    without_doctor_decision = (
        needs_doctor_decision
        and discharge_type in discharge_papers.PLANNED
        and await discharge_papers.doctor_decision(db, admission) is None
    )
    if without_doctor_decision and not acknowledge_no_doctor_decision:
        raise DischargeRefused(
            "doctor_decision_missing",
            "No doctor has asked for this discharge in HealthDoc. Ask the doctor, or confirm the discharge anyway.",
        )
    # Discharge went through with the checklist at 1 of 6 and no warning
    # (QA 16 Oct 2026). Leaving with mandatory items open needs saying so.
    if discharge_type == "discharged" and not acknowledge_incomplete_checklist:
        open_items = await discharge_papers.open_mandatory_items(db, admission.id)
        if open_items:
            raise DischargeRefused(
                "checklist_incomplete",
                f"{len(open_items)} mandatory admission checklist item(s) are still open: "
                + "; ".join(open_items[:3])
                + ". Complete them, or confirm the discharge anyway.",
            )

    discharge = Discharge(
        id=uuid.uuid4(), admission_id=admission.id, discharged_at=discharged_at or datetime.now(UTC),
        discharge_type=discharge_type, discharge_summary=discharge_summary, follow_up_date=follow_up_date,
        destination_facility_id=destination_facility_id, destination_facility_name=destination_facility_name,
        created_by=created_by,
    )
    db.add(discharge)

    admission.status = discharge_type
    admission.updated_by = created_by

    bed = await db.get(Bed, admission.bed_id)
    if bed is not None:
        # Not 'vacant': a discharged patient's bed needs stripping and
        # disinfecting before the next admission. Housekeeping frees it.
        from app.housekeeping.service import request_bed_turnover

        await request_bed_turnover(db, bed=bed, admission_id=admission.id, source="discharge")
    # The kitchen stops cooking for a bed that is empty.
    from app.dietary.service import stop_for_discharge

    await stop_for_discharge(db, admission.id, created_by)

    for target in _DISCHARGE_NOTIFICATION_TARGETS:
        db.add(DischargeNotification(id=uuid.uuid4(), discharge_id=discharge.id, target_module=target))

    # Close pending discharge dispositions for this admission/visit
    pending_discharge_disps = (
        await db.execute(
            select(ClinicalDisposition).where(
                or_(
                    ClinicalDisposition.visit_id == admission.visit_id,
                    ClinicalDisposition.patient_id == admission.patient_id,
                ),
                ClinicalDisposition.disposition_type.in_(LEAVING_DISPOSITIONS),
                ClinicalDisposition.status == "pending",
            )
        )
    ).scalars().all()
    for disp in pending_discharge_disps:
        disp.status = "transferred" if disp.disposition_type == "transfer" else "discharged"
        disp.updated_by = created_by

    visit = await db.get(Visit, admission.visit_id)
    if visit is not None and visit.status not in CLOSED_VISIT_STATUSES:
        visit.status = "completed"

    await db.flush()

    if discharge.discharge_summary:
        from app.integrations.abdm.hip.publisher import publish_document

        await publish_document(db, kind="discharge", source_id=discharge.id,
                               visit=visit, actor_id=created_by)
    await fhir_service.record_discharge_bundle(db, discharge, admission, visit.facility_id)

    await write_audit_log(
        db, facility_id=visit.facility_id, action="discharge", resource_type="discharges",
        resource_id=discharge.id, user_id=created_by, patient_id=admission.patient_id, visit_id=admission.visit_id,
        new_value={
            "discharge_type": discharge_type,
            **({"without_doctor_decision": True} if without_doctor_decision else {}),
        },
    )
    return discharge


async def get_movements(db: AsyncSession, admission_id: UUID) -> list[PatientMovementLog]:
    result = await db.execute(
        select(PatientMovementLog)
        .where(PatientMovementLog.admission_id == admission_id)
        .order_by(PatientMovementLog.moved_at.asc())
    )
    return list(result.scalars().all())


async def get_discharge(db: AsyncSession, admission_id: UUID) -> Discharge | None:
    result = await db.execute(select(Discharge).where(Discharge.admission_id == admission_id))
    return result.scalar_one_or_none()


async def get_ward_bed_grid(
    db: AsyncSession,
    ward_id: UUID,
    caller_facility_id: UUID,
    bed_clause: ColumnElement[bool] | None = None,
) -> list[dict]:
    """One row per bed, with the occupant's identity if occupied --
    authenticated clinical view, unlike the public queue display.
    Matches §20.1 (nurses manage patient list + bed status together)."""
    ward = await db.get(Ward, ward_id)
    if ward is None or ward.facility_id != caller_facility_id:
        raise WardNotFound(ward_id)

    # One query for the whole ward, not one per bed. The first version ran
    # a per-bed active-admission lookup and a Patient fetch in the loop, so a
    # 40-bed ward cost 81 round trips -- and this is the screen a nurse
    # refreshes constantly.
    #
    # The admitted-status filter belongs in the ON clause, not WHERE: in WHERE
    # it would turn the outer join inner and drop every vacant bed, leaving a
    # grid that shows only occupied beds. That is exactly the kind of bug that
    # looks right in a one-bed test fixture, which is why
    # test_ward_bed_grid_lists_every_bed_in_a_mixed_ward exists.
    #
    # Safe to join rather than aggregate because uq_admissions_active_bed
    # (0034) is a partial unique on bed_id WHERE status='admitted' -- at most
    # one active admission per bed, so no bed can fan out into two rows.
    from app.departments.models import Department

    query = (
        select(
            Bed.id, Bed.bed_number, Bed.status, Bed.department_id, Department.name, Department.name_hi,
            Admission.id, Admission.patient_id, Admission.admitted_at,
            Patient,
        )
        .select_from(Bed)
        .join(Ward, Ward.id == Bed.ward_id)
        .outerjoin(Department, Department.id == Bed.department_id)
        .outerjoin(
            Admission,
            and_(Admission.bed_id == Bed.id, Admission.status == "admitted"),
        )
        .outerjoin(Patient, Patient.id == Admission.patient_id)
        .where(Bed.ward_id == ward_id)
        .order_by(Bed.bed_number)
    )
    if bed_clause is not None:
        query = query.where(bed_clause)
    rows = await db.execute(query)

    today = datetime.now(UTC).date()
    grid = []
    for (bed_id, bed_number, bed_status, department_id, department_name, department_name_hi,
         admission_id, patient_id, admitted_at, patient) in rows.all():
        occupant = None
        if admission_id is not None:
            occupant = {
                "admission_id": admission_id,
                "patient_id": patient_id,
                "patient_name": patient.full_name if patient else None,
                "uhid": patient.uhid if patient else None,
                "patient_age": _patient_age_years(patient),
                "patient_age_days": (today - patient.dob).days if patient and patient.dob else None,
                "patient_sex": patient.sex if patient else None,
                "admitted_at": admitted_at,
            }
        grid.append({
            "bed_id": bed_id,
            "bed_number": bed_number,
            "status": bed_status,
            "department_id": department_id,
            "department_name": department_name,
            "department_name_hi": department_name_hi,
            "occupant": occupant,
        })
    grid.sort(key=lambda item: natural_bed_sort_key(item["bed_number"]))
    return grid


async def reconcile_bed_status(db: AsyncSession, facility_id: UUID | None = None) -> list[dict]:
    """admissions is authoritative; beds.status is a mirror, updated in
    the same transaction as the admission -- this never writes, only
    reports where the two disagree, so a human decides how to fix it.
    Two ways to disagree:
      - bed says occupied, but no active admission points to it
      - bed says vacant/reserved/maintenance, but an active admission does
    Optionally scoped to one facility via ward_id -> wards.facility_id;
    omit for a full sweep across every facility."""
    beds_query = select(Bed)
    if facility_id is not None:
        beds_query = beds_query.join(Ward, Ward.id == Bed.ward_id).where(Ward.facility_id == facility_id)
    beds = (await db.execute(beds_query)).scalars().all()
 
    admissions_result = await db.execute(select(Admission).where(Admission.status == "admitted"))
    active_admissions_by_bed = {a.bed_id: a for a in admissions_result.scalars().all()}
 
    mismatches = []
    for bed in beds:
        active_admission = active_admissions_by_bed.get(bed.id)
 
        if bed.status == "occupied" and active_admission is None:
            mismatches.append({
                "bed_id": bed.id,
                "ward_id": bed.ward_id,
                "bed_status": bed.status,
                "active_admission_id": None,
                "issue": "bed marked occupied but no active admission points to it",
            })
        elif bed.status != "occupied" and active_admission is not None:
            mismatches.append({
                "bed_id": bed.id,
                "ward_id": bed.ward_id,
                "bed_status": bed.status,
                "active_admission_id": active_admission.id,
                "issue": f"bed marked '{bed.status}' but admission {active_admission.id} is active on it",
            })

    return mismatches


# ---------------- HD-13: CLINICAL DISPOSITIONS ----------------

async def create_clinical_disposition(
    db: AsyncSession,
    *,
    facility_id: UUID,
    patient_id: UUID,
    visit_id: UUID,
    disposition_type: str,
    created_by: UUID,
    priority: str = "routine",
    encounter_id: UUID | None = None,
    recommended_ward_id: UUID | None = None,
    recommended_department_id: UUID | None = None,
    reason: str | None = None,
    notes: str | None = None,
    require_ward: bool = True,
) -> ClinicalDisposition:
    # Lock the visit row so two saves of the same visit serialise: without it
    # both could see "no pending order" and the To Admit queue showed the
    # patient twice.
    visit = (
        await db.execute(select(Visit).where(Visit.id == visit_id).with_for_update())
    ).scalar_one_or_none()
    if visit is None or visit.facility_id != facility_id or visit.patient_id != patient_id:
        raise VisitNotFound(visit_id)
    if visit.status in CLOSED_VISIT_STATUSES:
        raise DispositionInvalid(
            "visit_closed",
            "This visit is already closed. Start a new visit to record a clinical disposition.",
        )

    reason = (reason or "").strip() or None
    notes = (notes or "").strip() or None
    if disposition_type not in DISPOSITION_TYPES:
        raise DispositionInvalid("invalid_disposition_type", "Choose a valid disposition.")
    if priority not in DISPOSITION_PRIORITIES:
        raise DispositionInvalid("invalid_priority", "Choose a valid priority.")
    if disposition_type == "admit":
        # An admission order with no ward and no indication reaches nursing as
        # a bed request they cannot act on.
        # require_ward=False is the emergency board's admit: triage records the
        # decision and the bed manager picks the ward, so none exists yet.
        already_admitted = (
            await db.execute(
                select(Admission.id).where(
                    Admission.patient_id == patient_id,
                    Admission.status == "admitted",
                ).limit(1)
            )
        ).first()
        if already_admitted is not None:
            raise DispositionInvalid(
                "already_admitted",
                "This patient is already admitted to a bed. Use Ward transfer instead.",
            )
        if recommended_ward_id is None and require_ward:
            raise DispositionInvalid("ward_required", "Select the ward to admit the patient to.")
        if reason is None:
            raise DispositionInvalid("reason_required", "Enter the admission indication.")
    elif reason is None:
        raise DispositionInvalid("reason_required", "Enter the clinical justification.")
    if recommended_ward_id is not None:
        ward = await db.get(Ward, recommended_ward_id)
        if ward is None or ward.facility_id != facility_id or not ward.is_active:
            raise WardNotFound(recommended_ward_id)
        patient = await db.get(Patient, patient_id)
        _check_ward_eligibility(ward, patient, exc_cls=DispositionInvalid)

    # Deduplicate pending dispositions: per visit for all types, and across open
    # visits per (patient_id, facility_id) for 'admit' so the same patient is
    # never queued twice in the To Admit queue.
    existing_query = select(ClinicalDisposition).where(
        ClinicalDisposition.facility_id == facility_id,
        ClinicalDisposition.disposition_type == disposition_type,
        ClinicalDisposition.status == "pending",
    )
    if disposition_type == "admit":
        existing_query = existing_query.where(
            or_(
                ClinicalDisposition.visit_id == visit_id,
                ClinicalDisposition.patient_id == patient_id,
            )
        )
    else:
        existing_query = existing_query.where(ClinicalDisposition.visit_id == visit_id)
    existing = (
        await db.execute(existing_query.order_by(ClinicalDisposition.created_at.desc()))
    ).scalars().first()
    if existing is not None:
        if disposition_type == "admit":
            raise DispositionConflict(
                "admission_order_already_pending",
                "Admission order already pending for this visit.",
            )
        raise DispositionConflict(
            "disposition_already_pending",
            "A pending clinical disposition of this type already exists for this visit.",
        )

    disp = ClinicalDisposition(
        id=uuid.uuid4(),
        facility_id=facility_id,
        patient_id=patient_id,
        visit_id=visit_id,
        encounter_id=encounter_id,
        disposition_type=disposition_type,
        priority=priority,
        recommended_ward_id=recommended_ward_id,
        recommended_department_id=recommended_department_id,
        reason=reason,
        status="pending",
        notes=notes,
        created_by=created_by,
    )
    try:
        async with db.begin_nested():
            db.add(disp)
            await db.flush()
    except IntegrityError as exc:
        if disp in db:
            db.expunge(disp)
        if disposition_type == "admit":
            raise DispositionConflict(
                "admission_order_already_pending",
                "Admission order already pending for this visit.",
            ) from exc
        raise DispositionConflict(
            "disposition_already_pending",
            "A pending clinical disposition of this type already exists for this visit.",
        ) from exc

    await write_audit_log(
        db,
        facility_id=facility_id,
        action="create",
        resource_type="clinical_dispositions",
        resource_id=disp.id,
        user_id=created_by,
        patient_id=patient_id,
        visit_id=visit_id,
        new_value={"disposition_type": disposition_type, "priority": priority, "status": "pending"},
    )
    return disp


async def list_pending_admissions(
    db: AsyncSession,
    *,
    facility_id: UUID,
    ward_clause: ColumnElement[bool] | None = None,
    department_id: UUID | None = None,
) -> list[dict]:
    from app.departments.models import Department
    from app.users.models import User

    active_admitted_patients = select(Admission.patient_id).where(Admission.status == "admitted")

    query = (
        select(
            ClinicalDisposition.id.label("disposition_id"),
            Patient.id.label("patient_id"),
            Patient.full_name.label("patient_name"),
            Patient.uhid.label("patient_uhid"),
            Patient.thid.label("patient_thid"),
            Patient.sex.label("patient_sex"),
            Patient.dob.label("patient_dob"),
            Patient.age_years.label("patient_age_years"),
            Visit.id.label("visit_id"),
            Visit.visit_number.label("visit_number"),
            ClinicalDisposition.encounter_id,
            ClinicalDisposition.priority,
            ClinicalDisposition.recommended_ward_id,
            Ward.name.label("recommended_ward_name"),
            Ward.name_hi.label("recommended_ward_name_hi"),
            ClinicalDisposition.recommended_department_id,
            Department.name.label("recommended_department_name"),
            Department.name_hi.label("recommended_department_name_hi"),
            ClinicalDisposition.reason,
            ClinicalDisposition.created_by.label("doctor_id"),
            User.full_name.label("doctor_name"),
            ClinicalDisposition.created_at,
        )
        .join(Patient, Patient.id == ClinicalDisposition.patient_id)
        .join(Visit, Visit.id == ClinicalDisposition.visit_id)
        .outerjoin(Ward, Ward.id == ClinicalDisposition.recommended_ward_id)
        .outerjoin(Department, Department.id == ClinicalDisposition.recommended_department_id)
        .outerjoin(User, User.id == ClinicalDisposition.created_by)
        .where(
            ClinicalDisposition.facility_id == facility_id,
            ClinicalDisposition.disposition_type == "admit",
            ClinicalDisposition.status == "pending",
            Visit.status.notin_(CLOSED_VISIT_STATUSES),
            ClinicalDisposition.patient_id.notin_(active_admitted_patients),
        )
        .order_by(
            case(
                (ClinicalDisposition.priority == "emergency", 1),
                (ClinicalDisposition.priority == "urgent", 2),
                else_=3,
            ),
            ClinicalDisposition.created_at.desc(),
        )
    )
    if ward_clause is not None:
        if department_id is not None:
            query = query.where(
                or_(
                    ward_clause,
                    ClinicalDisposition.recommended_department_id == department_id,
                    Visit.department_id == department_id,
                )
            )
        else:
            query = query.where(ward_clause)
    rows = await db.execute(query)
    results = []
    seen_patients: set[UUID] = set()
    for r in rows.mappings():
        item = dict(r)
        if item["patient_id"] in seen_patients:
            continue
        seen_patients.add(item["patient_id"])
        age = item.get("patient_age_years")
        if age is None and item.get("patient_dob"):
            today = datetime.now(UTC).date()
            dob = item["patient_dob"]
            age = today.year - dob.year - ((today.month, today.day) < (dob.month, dob.day))
        item["patient_age"] = age
        item.pop("patient_dob", None)
        item.pop("patient_age_years", None)
        # An emergency arrival has a THID until identity is confirmed; showing
        # "Pending UHID" hid the only identifier the ward could match on.
        thid = item.pop("patient_thid", None)
        if not item.get("patient_uhid"):
            item["patient_uhid"] = thid or "Pending UHID"
        results.append(item)
    return results


async def list_encounter_dispositions(
    db: AsyncSession, *, facility_id: UUID, encounter_id: UUID
) -> list[ClinicalDisposition]:
    """What the doctor decided in one consultation or ward round, newest first."""
    rows = await db.execute(
        select(ClinicalDisposition)
        .where(
            ClinicalDisposition.facility_id == facility_id,
            ClinicalDisposition.encounter_id == encounter_id,
        )
        .order_by(ClinicalDisposition.created_at.desc())
    )
    return list(rows.scalars())


async def list_pending_discharges(
    db: AsyncSession,
    *,
    facility_id: UUID,
    ward_clause: ColumnElement[bool] | None = None,
) -> list[dict]:
    from app.users.models import User

    query = (
        select(
            Admission.id.label("admission_id"),
            Patient.id.label("patient_id"),
            Patient.full_name.label("patient_name"),
            Patient.uhid.label("patient_uhid"),
            Patient.thid.label("patient_thid"),
            Ward.id.label("ward_id"),
            Ward.name.label("ward_name"),
            Ward.name_hi.label("ward_name_hi"),
            Bed.id.label("bed_id"),
            Bed.bed_number.label("bed_number"),
            Admission.admitted_at,
            ClinicalDisposition.created_by.label("recommended_by_id"),
            User.full_name.label("recommended_by_name"),
            ClinicalDisposition.reason,
            ClinicalDisposition.disposition_type,
            ClinicalDisposition.created_at,
        )
        .join(Admission, Admission.patient_id == ClinicalDisposition.patient_id)
        .join(Patient, Patient.id == Admission.patient_id)
        .join(Ward, Ward.id == Admission.ward_id)
        .join(Bed, Bed.id == Admission.bed_id)
        .outerjoin(User, User.id == ClinicalDisposition.created_by)
        .where(
            ClinicalDisposition.facility_id == facility_id,
            # A transfer to another hospital also ends the stay here, so the ward
            # has to see it in the same list.
            ClinicalDisposition.disposition_type.in_(LEAVING_DISPOSITIONS),
            ClinicalDisposition.status == "pending",
            Admission.status == "admitted",
        )
        .order_by(ClinicalDisposition.created_at.asc())
    )
    if ward_clause is not None:
        query = query.where(ward_clause)
    rows = await db.execute(query)
    results = []
    seen_admissions: set[UUID] = set()
    for r in rows.mappings():
        item = dict(r)
        if item["admission_id"] in seen_admissions:
            continue
        seen_admissions.add(item["admission_id"])
        thid = item.pop("patient_thid", None)
        if not item.get("patient_uhid"):
            item["patient_uhid"] = thid or "Pending UHID"
        results.append(item)
    return results


async def cancel_clinical_disposition(
    db: AsyncSession,
    disposition_id: UUID,
    *,
    reason: str,
    updated_by: UUID,
    facility_id: UUID,
) -> ClinicalDisposition:
    disp = await db.get(ClinicalDisposition, disposition_id)
    if disp is None or disp.facility_id != facility_id:
        raise ClinicalDispositionNotFound(disposition_id)
    if disp.status != "pending":
        raise DispositionInvalid("not_pending", f"Disposition is already {disp.status} and cannot be cancelled.")
    old_status = disp.status
    disp.status = "cancelled"
    note_text = reason.strip()
    disp.notes = f"{disp.notes}\n[Cancelled] {note_text}".strip() if disp.notes else f"[Cancelled] {note_text}"
    disp.updated_by = updated_by
    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        action="update",
        resource_type="clinical_dispositions",
        resource_id=disp.id,
        user_id=updated_by,
        patient_id=disp.patient_id,
        visit_id=disp.visit_id,
        old_value={"status": old_status},
        new_value={"status": "cancelled"},
        reason=note_text,
    )
    await db.refresh(disp)
    return disp


async def update_clinical_disposition(
    db: AsyncSession,
    disposition_id: UUID,
    *,
    status: str | None = None,
    notes: str | None = None,
    updated_by: UUID,
    facility_id: UUID,
) -> ClinicalDisposition:
    disp = await db.get(ClinicalDisposition, disposition_id)
    if disp is None or disp.facility_id != facility_id:
        raise ClinicalDispositionNotFound(disposition_id)
    if status is not None:
        disp.status = status
    if notes is not None:
        disp.notes = notes
    disp.updated_by = updated_by
    try:
        async with db.begin_nested():
            await db.flush()
    except IntegrityError as exc:
        raise DispositionConflict(
            "admission_order_already_pending",
            "Admission order already pending for this visit.",
        ) from exc
    await db.refresh(disp)
    return disp


# ---------------- HD-16: ADMISSION CHECKLIST ----------------

_CHECKLIST_ORDER = {
    code: index
    for index, code in enumerate(
        ("id_wristband", "baseline_vitals", "allergy_diet", "med_reconciliation", "fall_safety_risk", "ward_orientation")
    )
}


async def get_admission_checklist(
    db: AsyncSession, admission_id: UUID, facility_id: UUID
) -> list[dict]:
    from app.users.models import User

    admission = await get_admission(db, admission_id, facility_id)
    if admission is None:
        raise AdmissionNotFound(admission_id)

    query = (
        select(
            AdmissionChecklistTask,
            User.full_name.label("completed_by_name"),
        )
        .outerjoin(User, User.id == AdmissionChecklistTask.completed_by)
        .where(
            AdmissionChecklistTask.admission_id == admission_id,
            AdmissionChecklistTask.facility_id == facility_id,
        )
        .order_by(AdmissionChecklistTask.created_at.asc())
    )
    rows = await db.execute(query)
    items = []
    # All six tasks share one created_at, so that order was arbitrary and a
    # completed item jumped to the bottom (QA 16 Oct 2026). The seeded order
    # is the clinical order.
    ordered = sorted(
        rows.all(),
        key=lambda row: (_CHECKLIST_ORDER.get(row[0].task_code, len(_CHECKLIST_ORDER)), row[0].created_at),
    )
    for task, completed_by_name in ordered:
        data = {
            "id": task.id,
            "admission_id": task.admission_id,
            "task_code": task.task_code,
            "title": task.title,
            "category": task.category,
            "is_mandatory": task.is_mandatory,
            "status": task.status,
            "completed_at": task.completed_at,
            "completed_by": task.completed_by,
            "completed_by_name": completed_by_name,
            "skipped_reason": task.skipped_reason,
            "notes": task.notes,
            "created_at": task.created_at,
            "updated_at": task.updated_at,
        }
        items.append(data)
    return items


async def update_checklist_task(
    db: AsyncSession,
    *,
    admission_id: UUID,
    task_id: UUID,
    status: str,
    skipped_reason: str | None = None,
    notes: str | None = None,
    updated_by: UUID,
    facility_id: UUID,
) -> dict:
    from app.users.models import User

    task = await db.get(AdmissionChecklistTask, task_id)
    if task is None or task.admission_id != admission_id or task.facility_id != facility_id:
        raise ChecklistTaskNotFound(task_id)

    if status == "skipped" and len((skipped_reason or "").strip()) < 10:
        # "x" was accepted as the reason to skip identity verification and the
        # wristband (QA 16 Oct 2026).
        raise ChecklistSkipReasonRequired("Give a reason of at least 10 characters for skipping this item")
    if status == "completed" and task.task_code == "baseline_vitals":
        # The vitals item was ticked Completed while the chart showed
        # Vitals (0): the checklist must not claim a measurement that is not
        # on the record.
        from app.nursing.models import Vitals

        has_vitals = (
            await db.execute(select(Vitals.id).where(Vitals.admission_id == admission_id).limit(1))
        ).first()
        if has_vitals is None:
            raise ChecklistTaskBlocked(
                "vitals_not_recorded",
                "No vital signs are recorded for this stay yet. A nurse enters them on the Ward dashboard; "
                "then this item can be completed.",
            )

    if status not in ("pending", "completed", "skipped"):
        raise ChecklistTaskBlocked("invalid_status", "Choose completed, skipped or pending.")
    task.status = status
    if status in ("completed", "skipped"):
        task.completed_at = datetime.now(UTC)
        task.completed_by = updated_by
    else:
        task.completed_at = None
        task.completed_by = None

    task.skipped_reason = skipped_reason.strip() if skipped_reason else None
    if notes is not None:
        task.notes = notes

    await db.flush()
    await db.refresh(task)

    user_name = None
    if task.completed_by:
        u = await db.get(User, task.completed_by)
        if u:
            user_name = u.full_name

    return {
        "id": task.id,
        "admission_id": task.admission_id,
        "task_code": task.task_code,
        "title": task.title,
        "category": task.category,
        "is_mandatory": task.is_mandatory,
        "status": task.status,
        "completed_at": task.completed_at,
        "completed_by": task.completed_by,
        "completed_by_name": user_name,
        "skipped_reason": task.skipped_reason,
        "notes": task.notes,
        "created_at": task.created_at,
        "updated_at": task.updated_at,
    }


# ---------------- HD-15: ADMISSION CHART ----------------

async def get_admission_chart(
    db: AsyncSession,
    admission_id: UUID,
    facility_id: UUID,
    ward_clause: ColumnElement[bool] | None = None,
) -> dict:
    admission = await get_admission(db, admission_id, facility_id, ward_clause=ward_clause)
    if admission is None:
        raise AdmissionNotFound(admission_id)

    patient = await db.get(Patient, admission.patient_id)
    ward = await db.get(Ward, admission.ward_id)
    bed = await db.get(Bed, admission.bed_id)

    # Patient info
    patient_info = {
        "id": str(patient.id) if patient else "",
        "full_name": patient.full_name if patient else "",
        "uhid": patient.uhid or "Pending UHID" if patient else "",
        "sex": getattr(patient, "sex", None),
        "dob": str(patient.dob) if patient and getattr(patient, "dob", None) else None,
        "age_years": getattr(patient, "age_years", None),
        "mobile": getattr(patient, "mobile", None),
    }

    # Admission info
    admission_info = {
        "id": str(admission.id),
        "visit_id": str(admission.visit_id),
        "admitted_at": admission.admitted_at.isoformat() if admission.admitted_at else None,
        "status": admission.status,
        "ward_id": str(admission.ward_id),
        "ward_name": ward.name if ward else "",
        "ward_name_hi": getattr(ward, "name_hi", None) if ward else None,
        "bed_id": str(admission.bed_id),
        "bed_number": bed.bed_number if bed else "",
        "reason": admission.reason,
    }

    # Vitals (filtered by admission_id or patient_id)
    from app.nursing.models import Vitals
    vitals_res = await db.execute(
        select(Vitals)
        .where(
            (Vitals.admission_id == admission_id) |
            ((Vitals.patient_id == admission.patient_id) & (Vitals.measured_at >= admission.admitted_at))
        )
        .order_by(Vitals.measured_at.desc())
        .limit(20)
    )
    vitals_list = []
    for v in vitals_res.scalars().all():
        vitals_list.append({
            "id": str(v.id),
            "measured_at": v.measured_at.isoformat() if v.measured_at else None,
            "temp_c": float(v.temp_c) if v.temp_c is not None else None,
            "pulse_bpm": v.pulse_bpm,
            "resp_rate": v.resp_rate,
            "bp_systolic": v.bp_systolic,
            "bp_diastolic": v.bp_diastolic,
            "spo2_pct": v.spo2_pct,
            "pain_score": v.pain_score,
        })

    # Allergies
    from app.allergies.models import Allergy
    allergies_res = await db.execute(
        select(Allergy)
        .where(Allergy.patient_id == admission.patient_id, Allergy.status == "active")
        .order_by(Allergy.created_at.desc())
    )
    allergies_list = []
    for a in allergies_res.scalars().all():
        allergies_list.append({
            "id": str(a.id),
            "allergen_type": a.allergen_type,
            "substance_text": a.substance_text,
            "severity": a.severity,
            "reaction": a.reaction,
            "is_blocking": a.is_blocking,
        })

    # Diagnoses
    from app.opd.models import Diagnosis, Encounter
    diagnoses_res = await db.execute(
        select(Diagnosis)
        .join(Encounter, Encounter.id == Diagnosis.encounter_id)
        .where(Encounter.visit_id == admission.visit_id)
        .order_by(Diagnosis.is_primary.desc(), Diagnosis.created_at.desc())
    )
    diagnoses_list = []
    for d in diagnoses_res.scalars().all():
        diagnoses_list.append({
            "id": str(d.id),
            "icd_code": d.icd_code,
            "icd_version": d.icd_version,
            "diagnosis_text": d.diagnosis_text,
            "diagnosis_type": d.diagnosis_type,
            "is_primary": d.is_primary,
        })

    # Ward rounds of this stay, newest first, so the ward reads the doctor's plan
    # where it reads everything else about the patient.
    from app.users.models import User

    rounds_res = await db.execute(
        select(Encounter, User.full_name)
        .outerjoin(User, User.id == Encounter.provider_user_id)
        .where(
            Encounter.visit_id == admission.visit_id,
            Encounter.facility_id == facility_id,
            Encounter.encounter_type == "ward_round",
        )
        .order_by(Encounter.started_at.desc().nullslast(), Encounter.created_at.desc())
        .limit(30)
    )
    ward_rounds_list = [
        {
            "id": str(encounter.id),
            "started_at": encounter.started_at.isoformat() if encounter.started_at else None,
            "completed": encounter.ended_at is not None,
            "doctor_name": doctor_name,
            "chief_complaint": encounter.chief_complaint,
            "subjective": encounter.subjective,
            "objective": encounter.objective,
            "assessment": encounter.assessment,
            "plan": encounter.plan,
        }
        for encounter, doctor_name in rounds_res.all()
    ]

    # Orders (Labs, Radiology, Procedures) scoped strictly to this admission's visit
    from app.orders.models import Order
    orders_res = await db.execute(
        select(Order)
        .join(Encounter, Encounter.id == Order.encounter_id)
        .where(Encounter.visit_id == admission.visit_id)
        .order_by(Order.ordered_at.desc())
        .limit(30)
    )
    orders_list = []
    for o in orders_res.scalars().all():
        orders_list.append({
            "id": str(o.id),
            "order_number": o.order_number,
            "order_type": o.order_type,
            "priority": o.priority,
            "status": o.status,
            "ordered_at": o.ordered_at.isoformat() if o.ordered_at else None,
        })

    # Medications (Prescriptions) scoped strictly to this admission's visit (never lifetime OPD history)
    from app.orders.models import Prescription, PrescriptionItem
    stopper = aliased(User)
    presc_res = await db.execute(
        select(PrescriptionItem, stopper.full_name)
        .join(Prescription, Prescription.id == PrescriptionItem.prescription_id)
        .join(Encounter, Encounter.id == Prescription.encounter_id)
        .outerjoin(stopper, stopper.id == PrescriptionItem.stopped_by)
        .where(Encounter.visit_id == admission.visit_id)
        # The ones in force first, so a long list can't push one off the end.
        .order_by(PrescriptionItem.status.in_(("cancelled", "stopped")), PrescriptionItem.created_at.desc())
        .limit(100)
    )
    medications_list = []
    for pi, stopped_by_name in presc_res.all():
        medications_list.append({
            "id": str(pi.id),
            "prescription_id": pi.prescription_id,
            "medicine_name": pi.medicine_name,
            "dosage": pi.dosage,
            "frequency": pi.frequency,
            "duration_days": pi.duration_days,
            "route": pi.route,
            "status": pi.status,
            "instructions": pi.instructions,
            "stopped_at": pi.stopped_at.isoformat() if pi.stopped_at else None,
            "stopped_by_name": stopped_by_name,
            "stop_reason": pi.stop_reason,
        })

    # OT surgical cases & operative records linked to this admission or visit
    from app.ot.models import OtRecord, OtSchedule
    ot_res = await db.execute(
        select(OtSchedule, OtRecord)
        .outerjoin(OtRecord, OtRecord.ot_schedule_id == OtSchedule.id)
        .where(
            OtSchedule.facility_id == facility_id,
            or_(
                OtSchedule.admission_id == admission.id,
                OtSchedule.visit_id == admission.visit_id,
            ),
        )
        .order_by(OtSchedule.scheduled_start.desc())
        .limit(10)
    )
    ot_cases_list = []
    for sch, rec in ot_res.all():
        ot_cases_list.append({
            "schedule_id": str(sch.id),
            "theatre_number": sch.theatre_number,
            "procedure_name": sch.procedure_name,
            "scheduled_start": sch.scheduled_start.isoformat() if sch.scheduled_start else None,
            "status": sch.status,
            "surgical_safety_confirmed": sch.surgical_safety_confirmed,
            "procedure_performed": rec.procedure_performed if rec else None,
            "post_op_diagnosis": rec.post_op_diagnosis if rec else None,
            "recovery_status": rec.recovery_status if rec else None,
            "notes": rec.notes if rec else None,
        })

    # Checklist summary
    tasks_res = await db.execute(
        select(AdmissionChecklistTask).where(AdmissionChecklistTask.admission_id == admission.id)
    )
    all_tasks = tasks_res.scalars().all()
    completed_count = sum(1 for t in all_tasks if t.status == "completed")
    skipped_count = sum(1 for t in all_tasks if t.status == "skipped")
    pending_count = sum(1 for t in all_tasks if t.status == "pending")
    total_count = len(all_tasks)

    checklist_summary = {
        "total": total_count,
        "completed": completed_count,
        "skipped": skipped_count,
        "pending": pending_count,
        "percent_complete": round((completed_count + skipped_count) / total_count * 100) if total_count > 0 else 0,
    }

    return {
        "admission_id": admission.id,
        "patient": patient_info,
        "admission": admission_info,
        "vitals": vitals_list,
        "allergies": allergies_list,
        "diagnoses": diagnoses_list,
        "orders": orders_list,
        "medications": medications_list,
        "checklist_summary": checklist_summary,
        "ot_cases": ot_cases_list,
        "ward_rounds": ward_rounds_list,
    }
