"""Operation Theatre service — schedule management, conflict prevention, WHO surgical safety checklist, and operative records (HD-27)."""
from __future__ import annotations

import uuid
from datetime import date, datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import HTTPException, status
from sqlalchemy import ColumnElement, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission
from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.common.patient_scope import facility_timezone, require_patient_scope, require_visit_scope
from app.opd.models import Visit
from app.ot.models import OtRecord, OtSchedule
from app.ot.schemas import (
    OtRecordCreate,
    OtRecordOut,
    OtScheduleCreate,
    OtScheduleDetailOut,
    OtScheduleOut,
    OtSurgeonOut,
    WhoSafetyChecklistUpdate,
)
from app.patients.models import Patient
from app.departments.models import Department
from app.users import directory as user_directory
from app.users.models import User

MAX_OT_SLOT_HOURS = 12


def _aware_utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _ist(value: datetime) -> str:
    """A clash message the theatre desk can read; it carried a schedule UUID."""
    return _aware_utc(value).astimezone(ZoneInfo("Asia/Kolkata")).strftime("%d %b %H:%M")


def _to_schedule_out(schedule: OtSchedule, patient_name: str | None, patient_uhid: str | None) -> OtScheduleOut:
    return OtScheduleOut(
        id=schedule.id,
        facility_id=schedule.facility_id,
        patient_id=schedule.patient_id,
        patient_name=patient_name,
        patient_uhid=patient_uhid,
        visit_id=schedule.visit_id,
        theatre_number=schedule.theatre_number,
        scheduled_start=schedule.scheduled_start,
        scheduled_end=schedule.scheduled_end,
        actual_started_at=schedule.actual_started_at,
        procedure_name=schedule.procedure_name,
        status=schedule.status,
        admission_id=schedule.admission_id,
        department_id=schedule.department_id,
        pre_op_checklist=schedule.pre_op_checklist,
        cancel_reason=schedule.cancel_reason,
        surgical_safety_confirmed=schedule.surgical_safety_confirmed,
        created_at=schedule.created_at,
    )


async def create_ot_schedule(
    db: AsyncSession,
    facility_id: uuid.UUID,
    body: OtScheduleCreate,
    actor_user_id: uuid.UUID,
    *,
    actor_department_id: uuid.UUID | None = None,
    enforce_department_id: uuid.UUID | None = None,
) -> OtScheduleOut:
    """Create an OT schedule after enforcing ownership, duration, past-time,
    theatre overlap, and same-patient overlap."""
    await require_patient_scope(db, body.patient_id, facility_id)
    await require_visit_scope(db, body.visit_id, body.patient_id, facility_id)
    if body.admission_id:
        admission = (await db.execute(select(Admission.id).where(
            Admission.id == body.admission_id, Admission.visit_id == body.visit_id,
        ))).scalar_one_or_none()
        if admission is None:
            raise HTTPException(404, "Admission not found for this visit")
    start_utc = _aware_utc(body.scheduled_start)
    end_utc = _aware_utc(body.scheduled_end)
    if end_utc <= start_utc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="scheduled_end must be strictly greater than scheduled_start.",
        )
    if end_utc - start_utc > timedelta(hours=MAX_OT_SLOT_HOURS):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "ot_duration_too_long",
                "message": f"Surgery slot cannot exceed {MAX_OT_SLOT_HOURS} hours. Split staged procedures into separate bookings.",
            },
        )
    if start_utc < datetime.now(timezone.utc) - timedelta(minutes=15):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "scheduled_in_past",
                "message": "Scheduled surgery start time cannot be in the past.",
            },
        )

    # Concurrency and conflict guard: reject overlapping active cases in the same theatre
    conflict = (
        await db.execute(
            select(OtSchedule).where(
                OtSchedule.facility_id == facility_id,
                OtSchedule.theatre_number == body.theatre_number,
                OtSchedule.status.in_(["scheduled", "in_progress"]),
                OtSchedule.scheduled_start < body.scheduled_end,
                OtSchedule.scheduled_end > body.scheduled_start,
            )
        )
    ).scalar_one_or_none()

    if conflict is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "theatre_booked",
                "message": (
                    f"{body.theatre_number} is already booked from "
                    f"{_ist(conflict.scheduled_start)} to {_ist(conflict.scheduled_end)}. Choose another time or theatre."
                ),
            },
        )

    # Patient-overlap guard: the same patient cannot be in two theatres simultaneously
    patient_conflict = (
        await db.execute(
            select(OtSchedule).where(
                OtSchedule.facility_id == facility_id,
                OtSchedule.patient_id == body.patient_id,
                OtSchedule.status.in_(["scheduled", "in_progress"]),
                OtSchedule.scheduled_start < body.scheduled_end,
                OtSchedule.scheduled_end > body.scheduled_start,
            )
        )
    ).scalar_one_or_none()
    if patient_conflict is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "patient_already_scheduled",
                "message": (
                    f"This patient is already booked in {patient_conflict.theatre_number} from "
                    f"{_ist(patient_conflict.scheduled_start)} to {_ist(patient_conflict.scheduled_end)}."
                ),
            },
        )

    visit = await db.get(Visit, body.visit_id)
    if enforce_department_id is not None:
        if body.department_id is not None and body.department_id != enforce_department_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail={"code": "department_out_of_scope", "message": "You can only schedule surgeries for your own department."},
            )
        resolved_department_id = enforce_department_id
    else:
        resolved_department_id = (
            body.department_id
            or (visit.department_id if visit is not None else None)
            or actor_department_id
        )

    schedule = OtSchedule(
        id=uuid.uuid4(),
        facility_id=facility_id,
        department_id=resolved_department_id,
        patient_id=body.patient_id,
        visit_id=body.visit_id,
        theatre_number=body.theatre_number,
        scheduled_start=body.scheduled_start,
        scheduled_end=body.scheduled_end,
        procedure_name=body.procedure_name.strip(),
        status="scheduled",
        admission_id=body.admission_id,
        pre_op_checklist=body.pre_op_checklist,
        surgical_safety_confirmed=False,
        created_by=actor_user_id,
    )
    db.add(schedule)
    await db.flush()

    patient = (
        await db.execute(select(Patient).where(Patient.id == body.patient_id))
    ).scalar_one_or_none()

    return _to_schedule_out(schedule, patient.full_name if patient else None, patient.uhid if patient else None)


async def list_ot_schedules(
    db: AsyncSession,
    facility_id: uuid.UUID,
    theatre_number: str | None = None,
    case_status: str | None = None,
    date_from: datetime | None = None,
    date_to: datetime | None = None,
    dept_clause: ColumnElement[bool] | None = None,
) -> list[OtScheduleOut]:
    """List OT schedules for a facility with patient metadata."""
    query = (
        select(OtSchedule, Patient.full_name, Patient.uhid)
        .join(Patient, Patient.id == OtSchedule.patient_id)
        .where(OtSchedule.facility_id == facility_id)
    )

    if dept_clause is not None:
        query = query.where(dept_clause)
    if theatre_number:
        query = query.where(OtSchedule.theatre_number == theatre_number)
    if case_status:
        query = query.where(OtSchedule.status == case_status)
    if date_from:
        query = query.where(OtSchedule.scheduled_start >= date_from)
    if date_to:
        query = query.where(OtSchedule.scheduled_start <= date_to)

    query = query.order_by(OtSchedule.scheduled_start.asc())
    rows = (await db.execute(query)).all()

    return [_to_schedule_out(sch, full_name, uhid) for sch, full_name, uhid in rows]


async def _record_out(db: AsyncSession, schedule: OtSchedule, record: OtRecord) -> OtRecordOut:
    """The operative record with the people in it named.

    A completed case takes no further change, so its ``updated_by`` is whoever
    saved the record.
    """
    verified_by = (schedule.pre_op_checklist or {}).get("verified_by_user_id")
    checked_by = uuid.UUID(verified_by) if verified_by else None
    ids = {record.surgeon_user_id, record.anesthetist_user_id, schedule.updated_by, checked_by} - {None}
    rows = await db.execute(select(User.id, User.full_name, User.username).where(User.id.in_(ids)))
    names = {user_id: full_name or username for user_id, full_name, username in rows.all()}
    return OtRecordOut.model_validate(record).model_copy(
        update={
            "surgeon_name": names.get(record.surgeon_user_id),
            "anesthetist_name": names.get(record.anesthetist_user_id),
            "recorded_by_name": names.get(schedule.updated_by),
            "checklist_verified_by_name": names.get(checked_by),
        }
    )


async def get_ot_schedule(
    db: AsyncSession,
    schedule_id: uuid.UUID,
    facility_id: uuid.UUID,
    dept_clause: ColumnElement[bool] | None = None,
) -> OtScheduleDetailOut:
    """Get single OT schedule and its operative record."""
    stmt = (
        select(OtSchedule, Patient.full_name, Patient.uhid)
        .join(Patient, Patient.id == OtSchedule.patient_id)
        .where(OtSchedule.id == schedule_id, OtSchedule.facility_id == facility_id)
    )
    if dept_clause is not None:
        stmt = stmt.where(dept_clause)
    row = (await db.execute(stmt)).one_or_none()

    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="OT schedule not found in this facility.",
        )

    sch, full_name, uhid = row
    record = (
        await db.execute(select(OtRecord).where(OtRecord.ot_schedule_id == schedule_id))
    ).scalar_one_or_none()

    base = _to_schedule_out(sch, full_name, uhid)
    return OtScheduleDetailOut(
        **base.model_dump(),
        record=await _record_out(db, sch, record) if record else None,
    )


async def update_who_checklist(
    db: AsyncSession,
    schedule_id: uuid.UUID,
    facility_id: uuid.UUID,
    body: WhoSafetyChecklistUpdate,
    actor_user_id: uuid.UUID,
    dept_clause: ColumnElement[bool] | None = None,
) -> OtScheduleOut:
    """Sign off on WHO Surgical Safety Checklist phases (Sign-in, Time-out, Sign-out)."""
    stmt = select(OtSchedule).where(
        OtSchedule.id == schedule_id, OtSchedule.facility_id == facility_id
    )
    if dept_clause is not None:
        stmt = stmt.where(dept_clause)
    schedule = (await db.execute(stmt)).scalar_one_or_none()

    if schedule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="OT schedule not found.",
        )
    if schedule.status in ("cancelled", "completed"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "checklist_frozen",
                "message": f"WHO safety checklist cannot be modified after a case is {schedule.status}.",
            },
        )

    checklist_state = {
        "sign_in": body.sign_in_confirmed,
        "time_out": body.time_out_confirmed,
        "sign_out": body.sign_out_confirmed,
        "confirmed_by_role": body.confirmed_by_role,
        "notes": body.notes,
        "verified_at": datetime.now(timezone.utc).isoformat(),
        "verified_by_user_id": str(actor_user_id),
    }

    # WHO surgical safety checklist is confirmed when all three phases are complete
    all_phases_confirmed = (
        body.sign_in_confirmed and body.time_out_confirmed and body.sign_out_confirmed
    )

    schedule.pre_op_checklist = checklist_state
    schedule.surgical_safety_confirmed = all_phases_confirmed
    schedule.updated_by = actor_user_id
    await db.flush()

    patient = (
        await db.execute(select(Patient).where(Patient.id == schedule.patient_id))
    ).scalar_one_or_none()

    return _to_schedule_out(schedule, patient.full_name if patient else None, patient.uhid if patient else None)


async def start_ot_case(
    db: AsyncSession,
    schedule_id: uuid.UUID,
    facility_id: uuid.UUID,
    actor_user_id: uuid.UUID,
    dept_clause: ColumnElement[bool] | None = None,
) -> OtScheduleOut:
    """Transition scheduled case into in_progress after WHO Phase 1 Sign-In."""
    stmt = select(OtSchedule).where(
        OtSchedule.id == schedule_id, OtSchedule.facility_id == facility_id
    )
    if dept_clause is not None:
        stmt = stmt.where(dept_clause)
    schedule = (await db.execute(stmt)).scalar_one_or_none()

    if schedule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="OT schedule not found.",
        )

    if schedule.status != "scheduled":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot start case with status '{schedule.status}'.",
        )

    # A case booked for another day was started with one press of the wrong row
    # (HOD sheet, bug 9). Two hours of grace, for a list that runs past midnight.
    now = datetime.now(timezone.utc)
    booked = schedule.scheduled_start if schedule.scheduled_start.tzinfo else schedule.scheduled_start.replace(tzinfo=timezone.utc)
    zone = await facility_timezone(db, facility_id)
    booked_day = booked.astimezone(zone).date()
    if booked_day > now.astimezone(zone).date() and booked - now > timedelta(hours=2):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "booked_for_a_later_day",
                "message": f"This case is booked for {booked_day.day} {booked_day:%b %Y}. "
                           "If the surgery is brought forward, cancel it and book it again.",
            },
        )

    chk = schedule.pre_op_checklist or {}
    if not (bool(chk.get("sign_in")) and bool(chk.get("time_out"))):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "who_pre_incision_required",
                "message": "Complete Phase 1 (Sign-In) and Phase 2 (Time-Out) of the WHO Surgical Safety Checklist before starting the surgery.",
            },
        )

    schedule.status = "in_progress"
    schedule.actual_started_at = datetime.now(timezone.utc)
    schedule.updated_by = actor_user_id
    await db.flush()

    patient = (
        await db.execute(select(Patient).where(Patient.id == schedule.patient_id))
    ).scalar_one_or_none()

    return _to_schedule_out(schedule, patient.full_name if patient else None, patient.uhid if patient else None)


async def complete_ot_case(
    db: AsyncSession,
    schedule_id: uuid.UUID,
    facility_id: uuid.UUID,
    body: OtRecordCreate,
    actor_user_id: uuid.UUID,
    dept_clause: ColumnElement[bool] | None = None,
) -> OtScheduleDetailOut:
    """Complete case and record operative notes, swab/sponge counts, and team sign-offs."""
    stmt = select(OtSchedule).where(
        OtSchedule.id == schedule_id, OtSchedule.facility_id == facility_id
    )
    if dept_clause is not None:
        stmt = stmt.where(dept_clause)
    schedule = (await db.execute(stmt)).scalar_one_or_none()

    if schedule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="OT schedule not found.",
        )

    if schedule.status not in ("scheduled", "in_progress"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot complete case with status '{schedule.status}'.",
        )

    # Sponge / needle count safety check
    if body.sponge_needle_count_correct is False:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Surgical safety alert: Case completion blocked due to incorrect sponge/needle count.",
        )

    # WHO Surgical Safety Checklist Phases 1-3 required before completion
    chk = schedule.pre_op_checklist or {}
    if not (bool(chk.get("sign_in")) and bool(chk.get("time_out")) and bool(chk.get("sign_out"))):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "who_checklist_incomplete",
                "message": "Complete all three WHO Surgical Safety Checklist phases (Sign-In, Time-Out, and Sign-Out) before completing the surgery.",
            },
        )

    # Each of these used to reach the database unchecked and come back as a
    # constraint violation, which the screen showed as "Something went wrong
    # on the server" with nothing the surgeon could correct (QA, Dec 2026).
    ended_at = body.ended_at or datetime.now(timezone.utc)
    started_at = body.started_at
    if started_at.tzinfo is None:
        started_at = started_at.replace(tzinfo=timezone.utc)
    if ended_at.tzinfo is None:
        ended_at = ended_at.replace(tzinfo=timezone.utc)
    if ended_at <= started_at:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="The surgery end time must be after the start time.",
        )
    if started_at > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="The surgery start time cannot be in the future.",
        )
    if ended_at > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="The surgery end time cannot be in the future.",
        )
    doctors = await user_directory.doctor_subs()
    for label, user_id, require_doctor in (
        ("Surgeon", body.surgeon_user_id, True),
        ("Anaesthetist", body.anesthetist_user_id, False),
    ):
        if user_id is None:
            continue
        member = (
            await db.execute(
                select(User.id, User.keycloak_sub).where(
                    User.id == user_id, User.facility_id == facility_id, User.is_active.is_(True)
                )
            )
        ).first()
        if member is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{label} is not an active staff member of this hospital.",
            )
        if require_doctor and member[1] not in doctors:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={
                    "code": "surgeon_must_be_doctor",
                    "message": "Operating surgeon must be an active doctor of this hospital.",
                },
            )
    existing_record = (
        await db.execute(select(OtRecord.id).where(OtRecord.ot_schedule_id == schedule_id).limit(1))
    ).scalar_one_or_none()
    if existing_record is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An operative record already exists for this case.",
        )

    schedule.status = "completed"
    schedule.updated_by = actor_user_id

    # Create operative record
    record = OtRecord(
        id=uuid.uuid4(),
        ot_schedule_id=schedule_id,
        started_at=started_at,
        ended_at=ended_at,
        surgeon_user_id=body.surgeon_user_id,
        anesthetist_user_id=body.anesthetist_user_id,
        notes=body.notes,
        pre_op_diagnosis=body.pre_op_diagnosis,
        post_op_diagnosis=body.post_op_diagnosis,
        procedure_performed=body.procedure_performed or schedule.procedure_name,
        anesthesia_type=body.anesthesia_type,
        scrub_nurse=body.scrub_nurse,
        circulating_nurse=body.circulating_nurse,
        implants_used=body.implants_used,
        sponge_needle_count_correct=body.sponge_needle_count_correct,
        specimens_sent=body.specimens_sent,
        complications=body.complications,
        recovery_status=body.recovery_status or None,
    )
    db.add(record)
    await db.flush()
    # ot_records has no facility of its own for the automatic trail to use.
    await write_audit_log(
        db,
        facility_id=facility_id,
        action=AuditAction.CREATE,
        resource_type="ot_records",
        resource_id=record.id,
        user_id=actor_user_id,
        patient_id=schedule.patient_id,
        visit_id=schedule.visit_id,
        department_id=schedule.department_id,
        new_value={
            "ot_schedule_id": str(schedule_id),
            "procedure_performed": record.procedure_performed,
            "surgeon_user_id": str(record.surgeon_user_id),
            "anesthetist_user_id": str(record.anesthetist_user_id) if record.anesthetist_user_id else None,
            "started_at": started_at.isoformat(),
            "ended_at": ended_at.isoformat(),
        },
    )

    patient = (
        await db.execute(select(Patient).where(Patient.id == schedule.patient_id))
    ).scalar_one_or_none()

    base = _to_schedule_out(schedule, patient.full_name if patient else None, patient.uhid if patient else None)
    return OtScheduleDetailOut(
        **base.model_dump(),
        record=await _record_out(db, schedule, record),
    )


async def cancel_ot_case(
    db: AsyncSession,
    schedule_id: uuid.UUID,
    facility_id: uuid.UUID,
    cancel_reason: str,
    actor_user_id: uuid.UUID,
    dept_clause: ColumnElement[bool] | None = None,
) -> OtScheduleOut:
    """Cancel an OT schedule with an explicit audit reason."""
    reason_clean = (cancel_reason or "").strip()
    if not reason_clean:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"code": "cancel_reason_required", "message": "Enter a reason for cancelling this surgery."},
        )

    stmt = select(OtSchedule).where(
        OtSchedule.id == schedule_id, OtSchedule.facility_id == facility_id
    )
    if dept_clause is not None:
        stmt = stmt.where(dept_clause)
    schedule = (await db.execute(stmt)).scalar_one_or_none()

    if schedule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="OT schedule not found.",
        )

    if schedule.status == "completed":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot cancel an already completed OT case.",
        )

    schedule.status = "cancelled"
    schedule.cancel_reason = reason_clean
    schedule.surgical_safety_confirmed = False
    schedule.updated_by = actor_user_id
    await db.flush()

    patient = (
        await db.execute(select(Patient).where(Patient.id == schedule.patient_id))
    ).scalar_one_or_none()

    return _to_schedule_out(schedule, patient.full_name if patient else None, patient.uhid if patient else None)


async def get_theatre_day_list(
    db: AsyncSession,
    facility_id: uuid.UUID,
    target_date: date,
    dept_clause: ColumnElement[bool] | None = None,
) -> dict[str, list[OtScheduleOut]]:
    """Return day's cases grouped by theatre room (in IST day boundaries)."""
    ist = ZoneInfo("Asia/Kolkata")
    start_dt = datetime.combine(target_date, time.min, tzinfo=ist).astimezone(timezone.utc)
    end_dt = datetime.combine(target_date, time.max, tzinfo=ist).astimezone(timezone.utc)

    schedules = await list_ot_schedules(
        db=db,
        facility_id=facility_id,
        date_from=start_dt,
        date_to=end_dt,
        dept_clause=dept_clause,
    )

    grouped: dict[str, list[OtScheduleOut]] = {}
    for item in schedules:
        grouped.setdefault(item.theatre_number, []).append(item)

    return grouped


async def list_ot_surgeons(
    db: AsyncSession,
    facility_id: uuid.UUID,
) -> list[OtSurgeonOut]:
    """Return active doctors in this facility eligible to be recorded as operating surgeon."""
    doctors = await user_directory.doctor_subs()
    rows = (
        await db.execute(
            select(User.id, User.full_name, User.username, User.keycloak_sub, User.department_id, Department.name)
            .outerjoin(Department, Department.id == User.department_id)
            .where(User.facility_id == facility_id, User.is_active.is_(True))
            .order_by(User.full_name.asc(), User.username.asc())
        )
    ).all()
    return [
        OtSurgeonOut(
            id=user_id,
            full_name=(full_name or username or "").strip(),
            department_id=department_id,
            department_name=department_name,
        )
        for user_id, full_name, username, keycloak_sub, department_id, department_name in rows
        if keycloak_sub in doctors
    ]
