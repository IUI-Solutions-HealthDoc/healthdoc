"""wards module router — endpoints land here; see this module's GitHub issues."""
import re
import uuid
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions import service
from app.admissions.models import Admission, Bed, Ward
from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.given_reason import GivenReason, OptionalReason
from app.common.idempotency import (
    check_idempotency,
    hash_request_body,
    record_idempotent_response,
    require_idempotency_key,
)
from app.wards.schemas import (
    BedGridItemOut,
    BedGridOut,
    BedMismatchOut,
    BedOccupantOut,
    BedReconciliationOut,
    WardCreate,
    WardOut,
    WardRules,
)
from app.wards.scope import bed_filter, natural_bed_sort_key, ward_filter, ward_or_beds_filter

router = APIRouter(prefix="/wards", tags=["wards"])


_WARD_ROLES = ("doctor", "nurse", "admin", "hod")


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
    return {"module": "wards", "status": "ok"}


class LocationBedOut(BaseModel):
    bed_id: uuid.UUID
    bed_number: str
    status: str


class LocationOut(BaseModel):
    ward_id: uuid.UUID
    ward_name: str
    beds: list[LocationBedOut]


@router.get(
    "/locations",
    response_model=list[LocationOut],
    dependencies=[Depends(require_roles(*_WARD_ROLES, "hod", "supervisor"))],
)
async def list_locations(current_db_user: CurrentDbUser, db: AsyncSession = Depends(get_db)) -> list[LocationOut]:
    """Active wards and their beds with no occupant: what kitchen, laundry and
    housekeeping screens pick from. HOD and the services supervisor need the
    places, not the bed grid, which names the patient in each bed. An HOD gets
    only their department's wards (see app.wards.scope)."""
    stmt = (
        select(Ward.id, Ward.name, Bed.id, Bed.bed_number, Bed.status)
        .outerjoin(Bed, Bed.ward_id == Ward.id)
        .where(Ward.facility_id == current_db_user.facility_id, Ward.is_active.is_(True))
        .order_by(Ward.name, Bed.bed_number)
    )
    if (clause := ward_filter(current_db_user)) is not None:
        stmt = stmt.where(clause)
    rows = (await db.execute(stmt)).all()
    out: dict[uuid.UUID, LocationOut] = {}
    for ward_id, ward_name, bed_id, bed_number, bed_status in rows:
        location = out.setdefault(ward_id, LocationOut(ward_id=ward_id, ward_name=ward_name, beds=[]))
        if bed_id is not None:
            location.beds.append(LocationBedOut(bed_id=bed_id, bed_number=bed_number, status=bed_status))
    for location in out.values():
        location.beds.sort(key=lambda b: natural_bed_sort_key(b.bed_number))
    return list(out.values())


@router.get(
    "",
    response_model=list[WardOut],
    dependencies=[Depends(require_roles(*_WARD_ROLES))],
)
async def list_wards(
    current_db_user: CurrentDbUser,
    active_only: bool = Query(default=True),
    scope: Literal["default", "all"] = Query(default="default"),
    db: AsyncSession = Depends(get_db),
) -> list[WardOut]:
    query = select(Ward).where(Ward.facility_id == current_db_user.facility_id)
    if active_only:
        query = query.where(Ward.is_active.is_(True))
    # Dual-role clinicians (doctor + hod) recommending an IPD admission from
    # Consultation need the facility's full active ward list (e.g. ICU,
    # Female Ward, Surgical Ward) rather than only their own department's
    # wards; department-scoped HOD management screens keep the default scope.
    allow_facility_wards = scope == "all" and "doctor" in set(current_db_user.roles)
    if not allow_facility_wards and (clause := ward_or_beds_filter(current_db_user)) is not None:
        query = query.where(clause)
    query = query.order_by(Ward.name)
    rows = (await db.execute(query)).scalars().all()
    return [WardOut.model_validate(row) for row in rows]


@router.post(
    "",
    response_model=WardOut,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_roles("admin"))],
)
async def create_ward(
    payload: WardCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> WardOut:
    """Create a ward at the caller's facility."""
    from app.departments.models import Department

    if payload.department_id is not None:
        department = await db.get(Department, payload.department_id)
        if department is None or department.facility_id != current_db_user.facility_id:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                {"code": "department_not_found", "message": "Department not found"},
            )
        if not department.is_active:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                {"code": "invalid_department", "message": "Select an active department in your facility."},
            )

    existing = (
        await db.execute(
            select(Ward.id).where(
                Ward.facility_id == current_db_user.facility_id,
                Ward.is_active.is_(True),
                func.lower(Ward.name) == payload.name.lower(),
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            {"code": "ward_name_exists", "message": f"Ward '{payload.name}' already exists in this facility"},
        )

    ward = Ward(
        id=uuid.uuid4(),
        name=payload.name,
        name_hi=payload.name_hi,
        department_id=payload.department_id,
        facility_id=current_db_user.facility_id,
        is_active=True,
        ward_type=payload.ward_type,
        min_age_years=payload.min_age_years,
        max_age_years=payload.max_age_years,
        allowed_sex=payload.allowed_sex,
    )
    db.add(ward)
    await db.flush()
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.CREATE,
        resource_type="wards",
        user_id=current_db_user.id,
        resource_id=ward.id,
        new_value={
            "name": ward.name,
            "department_id": str(ward.department_id) if ward.department_id else None,
            "department": await _department_name(db, ward.department_id),
            "ward_type": ward.ward_type,
            "allowed_sex": ward.allowed_sex,
        },
    )
    return WardOut.model_validate(ward)


@router.get(
    "/beds/reconciliation",
    response_model=BedReconciliationOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def get_bed_reconciliation(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> BedReconciliationOut:
    """Where beds.status and the admissions table disagree, for this facility.

    Declared before /{ward_id}/beds on purpose: FastAPI matches in declaration
    order, and although "beds" would fail UUID parsing today, a future change
    to a string ward key would silently shadow this route.

    Always scoped to the caller's facility. reconcile_bed_status() accepts
    facility_id=None for a full cross-facility sweep, but that stays available
    to the maintenance job only — an HTTP surface that returns another
    facility's bed board is a tenancy leak, not an admin convenience.
    """
    mismatches = await service.reconcile_bed_status(db, current_db_user.facility_id)
    return BedReconciliationOut(
        facility_id=current_db_user.facility_id,
        mismatch_count=len(mismatches),
        mismatches=[BedMismatchOut(**m) for m in mismatches],
    )


@router.get(
    "/{ward_id}/beds",
    response_model=BedGridOut,
    dependencies=[Depends(require_roles(*_WARD_ROLES))],
)
async def get_ward_bed_grid(
    ward_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> BedGridOut:
    if (clause := ward_or_beds_filter(current_db_user)) is not None and not await db.scalar(
        select(Ward.id).where(Ward.id == ward_id, Ward.facility_id == current_db_user.facility_id, clause)
    ):
        raise HTTPException(status.HTTP_404_NOT_FOUND, {"code": "ward_not_found", "message": "Ward not found"})
    try:
        grid = await service.get_ward_bed_grid(
            db, ward_id, current_db_user.facility_id, bed_clause=bed_filter(current_db_user))
    except service.WardNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Ward not found")

    return BedGridOut(
        ward_id=ward_id,
        items=[
            BedGridItemOut(
                bed_id=item["bed_id"],
                bed_number=item["bed_number"],
                status=item["status"],
                department_id=item["department_id"],
                department_name=item["department_name"],
                department_name_hi=item["department_name_hi"],
                occupant=BedOccupantOut(**item["occupant"]) if item["occupant"] else None,
            )
            for item in grid
        ],
    )


# ---------------------------------------------------------------- bed management
#
# Nothing created beds: a new facility's wards had none, so nobody could be
# admitted until someone wrote SQL (QA 10 Oct 2026). Beds are added and taken
# out of service, never deleted; admissions reference them for ever.


class BedCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    # Letters/digits in groups joined by ONE separator: 7, A-12, ICU 3, 2/B.
    # The old pattern let any run of separators through, so "5---" became a bed.
    bed_number: str = Field(
        min_length=1, max_length=20, pattern=r"^[A-Za-z0-9]+(?:[ ./-][A-Za-z0-9]+)*$"
    )


class BedStatusChange(BaseModel):
    status: Literal["vacant", "maintenance"]
    reason: GivenReason = Field(min_length=3, max_length=300)


class BedOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    ward_id: uuid.UUID
    bed_number: str
    status: str
    department_id: uuid.UUID | None = None


async def _scoped_ward(
    db: AsyncSession, ward_id: uuid.UUID, facility_id: uuid.UUID, *, lock: bool = False
) -> Ward:
    ward = await db.get(Ward, ward_id, with_for_update=lock)
    if ward is None or ward.facility_id != facility_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Ward not found")
    return ward


def _same_on_a_board(number: str) -> str:
    """F-003, F-03 and F-3 are one bed to anyone reading a bed board."""
    return re.sub(r"(?<!\d)0+(?=\d)", "", number.upper())


async def _refuse_taken_number(
    db: AsyncSession, ward_id: uuid.UUID, number: str, *, except_bed: uuid.UUID | None = None
) -> None:
    """The caller holds the ward's lock, so two admins cannot add F-3 and F-03 at once."""
    beds = (await db.execute(select(Bed).where(Bed.ward_id == ward_id, Bed.id != except_bed))).scalars().all()
    alike = [bed for bed in beds if _same_on_a_board(bed.bed_number) == _same_on_a_board(number)]
    if not alike:
        return
    bed = next((row for row in alike if row.bed_number == number), alike[0])
    message = f"Bed {bed.bed_number} already exists in this ward."
    if bed.bed_number != number:
        message = f"Bed {bed.bed_number} already exists in this ward, and {number} would look like the same bed."
    if bed.status == "maintenance":
        message += " It is out of service; bring it back into service from the list."
    raise HTTPException(status.HTTP_409_CONFLICT, {"code": "bed_number_taken", "message": message})


@router.post(
    "/{ward_id}/beds",
    response_model=BedOut,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_roles("admin"))],
)
async def add_bed(
    ward_id: uuid.UUID, payload: BedCreate, current_db_user: CurrentDbUser,
    idempotency_key: str = Depends(require_idempotency_key),
    db: AsyncSession = Depends(get_db),
) -> BedOut:
    """Add a bed. A repeat of the same request returns the bed it made; a new
    request for a number the ward already has is refused, because "added" over
    a bed that is out of service left it out of service (QA, 26 Dec 2026)."""
    ward = await _scoped_ward(db, ward_id, current_db_user.facility_id, lock=True)
    endpoint = "POST /wards/{ward_id}/beds"
    existing = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(payload, ward_id), current_db_user.id)
    if existing is not None:
        return BedOut.model_validate(existing.response_body)
    number = " ".join(payload.bed_number.split()).upper()
    await _refuse_taken_number(db, ward_id, number)
    bed = Bed(id=uuid.uuid4(), ward_id=ward_id, bed_number=number, status="vacant")
    db.add(bed)
    try:
        async with db.begin_nested():
            await db.flush()
    except IntegrityError:
        raise HTTPException(status.HTTP_409_CONFLICT, {"code": "bed_number_taken",
                            "message": f"Bed {number} already exists in this ward"}) from None
    await write_audit_log(
        db, facility_id=current_db_user.facility_id, action=AuditAction.CREATE, resource_type="beds",
        user_id=current_db_user.id, resource_id=bed.id, new_value={"ward": ward.name, "ward_id": str(ward_id), "bed_number": number},
    )
    out = BedOut.model_validate(bed)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.patch(
    "/beds/{bed_id}",
    response_model=BedOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def change_bed_status(
    bed_id: uuid.UUID, payload: BedStatusChange, current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> BedOut:
    """Take a bed out of service (maintenance) or bring it back (vacant).

    Occupancy is the admission's, not this endpoint's: a bed with an active
    admission cannot be changed here (beds.status mirrors admissions).
    """
    bed = (await db.execute(select(Bed).where(Bed.id == bed_id).with_for_update())).scalar_one_or_none()
    if bed is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Bed not found")
    ward = await _scoped_ward(db, bed.ward_id, current_db_user.facility_id)
    occupied = (await db.execute(
        select(Admission.id).where(Admission.bed_id == bed.id, Admission.status == "admitted").limit(1)
    )).scalar_one_or_none()
    if occupied is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, {"code": "bed_occupied",
                            "message": "A patient is admitted to this bed. Transfer or discharge them first."})
    if bed.status not in ("vacant", "maintenance", "cleaning"):
        raise HTTPException(status.HTTP_409_CONFLICT, {"code": "bed_not_changeable",
                            "message": f"A {bed.status} bed cannot be changed here"})
    before = bed.status
    if before == "cleaning":
        # An admin overriding housekeeping closes the cleaning on the record,
        # with the admin's reason, rather than leaving an orphaned task open.
        from app.housekeeping.models import OPEN_STATUSES, HousekeepingTask
        from app.housekeeping.service import BED_HOLDING_TYPES

        for task in (await db.execute(select(HousekeepingTask).where(
            HousekeepingTask.bed_id == bed.id, HousekeepingTask.status.in_(OPEN_STATUSES),
            or_(HousekeepingTask.task_type.in_(BED_HOLDING_TYPES), HousekeepingTask.isolation_protocol.is_(True)),
        ))).scalars():
            task.status, task.cancel_reason = "cancelled", f"Bed set {payload.status} by admin: {payload.reason.strip()}"
            task.completed_at, task.completed_by = datetime.now(UTC), current_db_user.id
    bed.status = payload.status
    await db.flush()
    await write_audit_log(
        db, facility_id=current_db_user.facility_id, action=AuditAction.UPDATE, resource_type="beds",
        user_id=current_db_user.id, resource_id=bed.id, old_value={"ward": ward.name, "bed_number": bed.bed_number, "status": before},
        new_value={"ward": ward.name, "bed_number": bed.bed_number, "status": bed.status}, reason=payload.reason.strip(),
    )
    return BedOut.model_validate(bed)


class BedRenameRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    bed_number: str = Field(
        min_length=1, max_length=20, pattern=r"^[A-Za-z0-9]+(?:[ ./-][A-Za-z0-9]+)*$"
    )
    reason: OptionalReason = Field(default=None, max_length=300)


@router.patch(
    "/{ward_id}/beds/{bed_id}",
    response_model=BedOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def rename_bed(
    ward_id: uuid.UUID,
    bed_id: uuid.UUID,
    payload: BedRenameRequest,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> BedOut:
    """Rename a bed number within its ward (e.g. fixing legacy malformed bed codes)."""
    ward = await _scoped_ward(db, ward_id, current_db_user.facility_id, lock=True)
    bed = (
        await db.execute(select(Bed).where(Bed.id == bed_id, Bed.ward_id == ward_id).with_for_update())
    ).scalar_one_or_none()
    if bed is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Bed not found")
    new_number = " ".join(payload.bed_number.split()).upper()
    if new_number == bed.bed_number:
        return BedOut.model_validate(bed)
    await _refuse_taken_number(db, ward_id, new_number, except_bed=bed.id)
    before = bed.bed_number
    bed.bed_number = new_number
    try:
        async with db.begin_nested():
            await db.flush()
    except IntegrityError:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            {"code": "bed_number_taken", "message": f"Bed {new_number} already exists in this ward"},
        ) from None
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.UPDATE,
        resource_type="beds",
        user_id=current_db_user.id,
        resource_id=bed.id,
        old_value={"ward": ward.name, "bed_number": before},
        new_value={"ward": ward.name, "bed_number": new_number},
        # Never a made-up reason: the trail shows none when none was given.
        reason=payload.reason,
    )
    return BedOut.model_validate(bed)


class BedDepartmentChange(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    #: None puts the bed back with its ward's own department.
    department_id: uuid.UUID | None
    reason: OptionalReason = Field(default=None, max_length=300)


@router.patch(
    "/{ward_id}/beds/{bed_id}/department",
    response_model=BedOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def set_bed_department(
    ward_id: uuid.UUID, bed_id: uuid.UUID, payload: BedDepartmentChange, current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> BedOut:
    """Which department a bed belongs to, when that isn't its ward's. That
    department's HOD and consultants then cover the patient in it. The ward's
    own department is stored as none, so a bed follows its ward when the ward
    moves. Setting the same value again changes nothing and records nothing."""
    ward = await _scoped_ward(db, ward_id, current_db_user.facility_id)
    bed = (
        await db.execute(select(Bed).where(Bed.id == bed_id, Bed.ward_id == ward_id).with_for_update())
    ).scalar_one_or_none()
    if bed is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Bed not found")
    if payload.department_id is not None and payload.department_id != bed.department_id:
        await _active_department(db, payload.department_id, current_db_user.facility_id)
    wanted = None if payload.department_id == ward.department_id else payload.department_id
    before = bed.department_id
    if before != wanted:
        bed.department_id = wanted
        await db.flush()
        await write_audit_log(
            db, facility_id=current_db_user.facility_id, action=AuditAction.UPDATE, resource_type="beds",
            user_id=current_db_user.id, resource_id=bed.id,
            old_value={"ward": ward.name, "bed_number": bed.bed_number,
                       "department": await _department_name(db, before or ward.department_id)},
            new_value={"ward": ward.name, "bed_number": bed.bed_number,
                       "department": await _department_name(db, wanted or ward.department_id)},
            reason=payload.reason,
        )
    return BedOut.model_validate(bed)


async def _active_department(db: AsyncSession, department_id: uuid.UUID, facility_id: uuid.UUID) -> None:
    from app.departments.models import Department

    department = await db.get(Department, department_id)
    if department is None or department.facility_id != facility_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, {"code": "department_not_found",
                            "message": "Department not found"})
    if not department.is_active:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"code": "invalid_department",
                            "message": "Select an active department in your facility."})


class WardDepartmentChange(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    department_id: uuid.UUID | None = None
    #: One pick moves every bed of the ward to another HOD, so it says why.
    reason: GivenReason = Field(min_length=3, max_length=300)


async def _department_name(db: AsyncSession, department_id: uuid.UUID | None) -> str | None:
    from app.departments.models import Department

    if department_id is None:
        return None
    return (await db.execute(select(Department.name).where(Department.id == department_id))).scalar_one_or_none()


@router.patch(
    "/{ward_id}/department",
    response_model=WardOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def set_ward_department(
    ward_id: uuid.UUID, payload: WardDepartmentChange, current_db_user: CurrentDbUser,
    idempotency_key: str = Depends(require_idempotency_key),
    db: AsyncSession = Depends(get_db),
) -> WardOut:
    """Which department a ward belongs to. This is what limits an HOD's
    kitchen, laundry and housekeeping screens to their own wards; a ward with
    none is visible to nurses, admins and supervisors only. Setting the same
    value again changes nothing and records nothing."""
    from app.departments.models import Department

    ward = await _scoped_ward(db, ward_id, current_db_user.facility_id, lock=True)
    endpoint = "PATCH /wards/{ward_id}/department"
    existing = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(payload, ward_id), current_db_user.id)
    if existing is not None:
        return WardOut.model_validate(existing.response_body)
    if payload.department_id is not None:
        department = await db.get(Department, payload.department_id)
        if department is None or department.facility_id != current_db_user.facility_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, {"code": "department_not_found",
                                "message": "Department not found"})
        if not department.is_active and department.id != ward.department_id:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"code": "invalid_department",
                                "message": "Select an active department in your facility."})
    before = ward.department_id
    if before != payload.department_id:
        ward.department_id = payload.department_id
        await db.flush()
        await write_audit_log(
            db, facility_id=current_db_user.facility_id, action=AuditAction.UPDATE, resource_type="wards",
            user_id=current_db_user.id, resource_id=ward.id,
            # The names too: an auditor cannot read two UUIDs as "Emergency to
            # General Medicine", and a department can be renamed later.
            old_value={"ward": ward.name, "department_id": str(before) if before else None,
                       "department": await _department_name(db, before)},
            new_value={"ward": ward.name, "department_id": str(ward.department_id) if ward.department_id else None,
                       "department": await _department_name(db, ward.department_id)},
            reason=payload.reason,
        )
    out = WardOut.model_validate(ward)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.patch(
    "/{ward_id}/rules",
    response_model=WardOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def set_ward_rules(
    ward_id: uuid.UUID, payload: WardRules, current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> WardOut:
    """Who a ward admits from now on. Wards made before rules existed had none
    and took anyone. Patients already in the ward stay. Idempotent."""
    ward = await _scoped_ward(db, ward_id, current_db_user.facility_id)
    rules = payload.model_dump()
    before = {field: getattr(ward, field) for field in rules}
    if before != rules:
        for field, value in rules.items():
            setattr(ward, field, value)
        await db.flush()
        await write_audit_log(
            db, facility_id=current_db_user.facility_id, action=AuditAction.UPDATE, resource_type="wards",
            user_id=current_db_user.id, resource_id=ward.id,
            old_value={"ward": ward.name, **before}, new_value={"ward": ward.name, **rules},
        )
    return WardOut.model_validate(ward)
