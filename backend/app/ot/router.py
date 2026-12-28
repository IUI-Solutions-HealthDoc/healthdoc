"""Operation Theatre (OT) router — scheduling, WHO checklist verification, and operative notes (HD-27)."""
from __future__ import annotations

import uuid
from datetime import date, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.deps import get_current_actor_dependency
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.patient_scope import facility_today
from app.ot import service
from app.ot.models import OtSchedule
from app.ot.schemas import (
    OtRecordCreate,
    OtScheduleCancelRequest,
    OtScheduleCreate,
    OtScheduleDetailOut,
    OtScheduleOut,
    OtSurgeonOut,
    WhoSafetyChecklistUpdate,
)
from app.wards.scope import department_filter, is_department_scoped

# The actor dependency gives audit entries the person's role and address, not
# only the user id the schedule row records.
router = APIRouter(prefix="/ot", tags=["ot"], dependencies=[Depends(get_current_actor_dependency)])

_OT_ROLES = ("doctor", "nurse", "admin", "supervisor", "hod")


@router.get("/ping", dependencies=[Depends(require_roles("admin"))])
async def ping() -> dict:
    return {"module": "ot", "status": "ok"}


@router.get(
    "/surgeons",
    response_model=list[OtSurgeonOut],
    dependencies=[Depends(require_roles(*_OT_ROLES))],
    summary="Active doctors in this facility eligible as operating surgeon",
)
async def list_surgeons(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> list[OtSurgeonOut]:
    return await service.list_ot_surgeons(db=db, facility_id=current_db_user.facility_id)


@router.get(
    "/candidate-visits",
    dependencies=[Depends(require_roles(*_OT_ROLES))],
    summary="Open visits a theatre case can be booked against",
)
async def list_ot_candidate_visits(
    current_db_user: CurrentDbUser,
    q: str = Query(..., min_length=2, max_length=80),
    db: AsyncSession = Depends(get_db),
) -> list[dict]:
    """The Schedule form had no patient field and sent fixed placeholder ids,
    so every booking failed with "record not found" (QA 17 Oct 2026)."""
    from app.admissions.schemas import AdmittableVisitOut
    from app.admissions.service import find_admittable_visits

    rows = await find_admittable_visits(db, facility_id=current_db_user.facility_id, q=q, include_admitted=True)
    return [AdmittableVisitOut(**row).model_dump(mode="json") for row in rows]


@router.post(
    "/schedules",
    response_model=OtScheduleOut,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def create_schedule(
    body: OtScheduleCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> OtScheduleOut:
    """Schedule a surgical case in an operating theatre room."""
    enforce_dept: uuid.UUID | None = None
    if is_department_scoped(current_db_user):
        if current_db_user.department_id is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={"code": "department_required", "message": "Your HOD account is not linked to a department."},
            )
        enforce_dept = current_db_user.department_id
    schedule = await service.create_ot_schedule(
        db=db,
        facility_id=current_db_user.facility_id,
        body=body,
        actor_user_id=current_db_user.id,
        actor_department_id=current_db_user.department_id,
        enforce_department_id=enforce_dept,
    )
    await db.commit()
    return schedule


@router.get(
    "/schedules",
    response_model=list[OtScheduleOut],
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def list_schedules(
    current_db_user: CurrentDbUser,
    theatre_number: str | None = Query(None, description="Filter by theatre e.g. OT-1"),
    status: str | None = Query(None, description="scheduled | in_progress | completed | cancelled"),
    date_from: datetime | None = None,
    date_to: datetime | None = None,
    db: AsyncSession = Depends(get_db),
) -> list[OtScheduleOut]:
    """List operating theatre schedules for the caller's facility."""
    return await service.list_ot_schedules(
        db=db,
        facility_id=current_db_user.facility_id,
        theatre_number=theatre_number,
        case_status=status,
        date_from=date_from,
        date_to=date_to,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )


@router.get(
    "/schedules/{schedule_id}",
    response_model=OtScheduleDetailOut,
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def get_schedule(
    schedule_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> OtScheduleDetailOut:
    """Get schedule details and operative notes."""
    return await service.get_ot_schedule(
        db=db,
        schedule_id=schedule_id,
        facility_id=current_db_user.facility_id,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )


@router.patch(
    "/schedules/{schedule_id}/checklist",
    response_model=OtScheduleOut,
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def update_safety_checklist(
    schedule_id: uuid.UUID,
    body: WhoSafetyChecklistUpdate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> OtScheduleOut:
    """Sign off on WHO Surgical Safety Checklist (Sign-in, Time-out, Sign-out)."""
    schedule = await service.update_who_checklist(
        db=db,
        schedule_id=schedule_id,
        facility_id=current_db_user.facility_id,
        body=body,
        actor_user_id=current_db_user.id,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )
    await db.commit()
    return schedule


@router.post(
    "/schedules/{schedule_id}/start",
    response_model=OtScheduleOut,
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def start_case(
    schedule_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> OtScheduleOut:
    """Transition scheduled surgery to in_progress."""
    schedule = await service.start_ot_case(
        db=db,
        schedule_id=schedule_id,
        facility_id=current_db_user.facility_id,
        actor_user_id=current_db_user.id,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )
    await db.commit()
    return schedule


@router.post(
    "/schedules/{schedule_id}/complete",
    response_model=OtScheduleDetailOut,
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def complete_case(
    schedule_id: uuid.UUID,
    body: OtRecordCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> OtScheduleDetailOut:
    """Complete surgical case and record operative notes and swab/sponge reconciliation."""
    schedule = await service.complete_ot_case(
        db=db,
        schedule_id=schedule_id,
        facility_id=current_db_user.facility_id,
        body=body,
        actor_user_id=current_db_user.id,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )
    await db.commit()
    return schedule


@router.post(
    "/schedules/{schedule_id}/cancel",
    response_model=OtScheduleOut,
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def cancel_case(
    schedule_id: uuid.UUID,
    body: OtScheduleCancelRequest,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> OtScheduleOut:
    """Cancel an OT case with mandatory clinical/administrative reason."""
    schedule = await service.cancel_ot_case(
        db=db,
        schedule_id=schedule_id,
        facility_id=current_db_user.facility_id,
        cancel_reason=body.cancel_reason,
        actor_user_id=current_db_user.id,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )
    await db.commit()
    return schedule


@router.get(
    "/day-list",
    response_model=dict[str, list[OtScheduleOut]],
    dependencies=[Depends(require_roles(*_OT_ROLES))],
)
async def get_day_list(
    current_db_user: CurrentDbUser,
    target_date: date | None = None,
    db: AsyncSession = Depends(get_db),
) -> dict[str, list[OtScheduleOut]]:
    """Get all surgical cases for the day grouped by operating theatre room."""
    day = target_date or await facility_today(db, current_db_user.facility_id)
    return await service.get_theatre_day_list(
        db=db,
        facility_id=current_db_user.facility_id,
        target_date=day,
        dept_clause=department_filter(current_db_user, OtSchedule.department_id),
    )