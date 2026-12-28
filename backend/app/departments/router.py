"""departments module router — endpoints land here; see this module's GitHub issues."""
"""
CRUD for departments and rooms.
Mutations (create/update) are admin-only.
No delete endpoints — deactivation is PATCH is_active=false
"""

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession
 
from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.departments import service
from app.departments.schemas import (
    DepartmentCreate,
    DepartmentListOut,
    DepartmentOut,
    DepartmentUpdate,
    RoomCreate,
    RoomListOut,
    RoomOut,
    RoomUpdate,
)

router = APIRouter(prefix="/departments", tags=["departments"])


async def _audit(db: AsyncSession, user, resource: str, before: dict | None, after: dict) -> None:
    """Names, codes and closures appear on prescriptions, bills and reports, so
    who changed one is on the record. A save that changed nothing is not."""
    if before == after:
        return
    changed = [field for field in after if before is None or before[field] != after[field]]
    await write_audit_log(
        db, facility_id=user.facility_id, user_id=user.id, resource_type=resource, resource_id=uuid.UUID(after["id"]),
        action=AuditAction.CREATE if before is None else AuditAction.UPDATE,
        old_value=None if before is None else {field: before[field] for field in changed},
        new_value={field: after[field] for field in changed},
    )


def _department_dict(dept) -> dict:
    return DepartmentOut.model_validate(dept).model_dump(mode="json", exclude={"updated_at"})


def _room_dict(room) -> dict:
    return RoomOut.model_validate(room).model_dump(mode="json", exclude={"updated_at"})


# ---------------- CREATE DEPARTMENT ----------------
@router.post("", status_code=201, dependencies=[Depends(require_roles("admin"))])
async def create_department(
    payload: DepartmentCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    dept = await service.create_department(
        db,
        name=payload.name,
        name_hi=payload.name_hi,
        code=payload.code,
        facility_id=current_db_user.facility_id,
        takes_appointments=payload.takes_appointments,
    )
    await _audit(db, current_db_user, "departments", None, _department_dict(dept))
    return DepartmentOut.model_validate(dept).model_dump(mode="json")
 
 
# ---------------- LIST DEPARTMENTS ----------------
# Open to any authenticated user — needed for dropdowns across many modules.
@router.get("")
async def list_departments(
    current_db_user: CurrentDbUser,
    is_active: bool | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
    db: AsyncSession = Depends(get_db),
) -> dict:
    items, total = await service.list_departments(
        db,
        facility_id=current_db_user.facility_id,
        is_active=is_active,
        page=page,
        page_size=page_size,
    )
    return DepartmentListOut(
        items=[DepartmentOut.model_validate(d) for d in items],
        page=page,
        page_size=page_size,
        total=total,
    ).model_dump(mode="json")
 
 
# ---------------- CREATE ROOM ----------------
@router.post("/rooms", status_code=201, dependencies=[Depends(require_roles("admin"))])
async def create_room(
    payload: RoomCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    room = await service.create_room(
        db,
        department_id=payload.department_id,
        room_number=payload.room_number,
        facility_id=current_db_user.facility_id,
    )
    await _audit(db, current_db_user, "rooms", None, _room_dict(room))
    return RoomOut.model_validate(room).model_dump(mode="json")
 
 
# ---------------- LIST ROOMS ----------------
@router.get("/rooms")
async def list_rooms(
    current_db_user: CurrentDbUser,
    department_id: uuid.UUID | None = None,
    is_active: bool | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
    db: AsyncSession = Depends(get_db),
) -> dict:
    items, total = await service.list_rooms(
        db,
        department_id=department_id,
        is_active=is_active,
        page=page,
        page_size=page_size,
        facility_id=current_db_user.facility_id,
    )
    return RoomListOut(
        items=[RoomOut.model_validate(r) for r in items],
        page=page,
        page_size=page_size,
        total=total,
    ).model_dump(mode="json")
 
 
# ---------------- GET ROOM ----------------
@router.get("/rooms/{room_id}")
async def get_room(
    room_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    room = await service.get_room(db, room_id, current_db_user.facility_id)
    return RoomOut.model_validate(room).model_dump(mode="json")
 
 
# ---------------- UPDATE ROOM ----------------
@router.patch("/rooms/{room_id}", dependencies=[Depends(require_roles("admin"))])
async def update_room(
    room_id: uuid.UUID,
    payload: RoomUpdate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    before = _room_dict(await service.get_room(db, room_id, current_db_user.facility_id))
    room = await service.update_room(
        db,
        room_id,
        room_number=payload.room_number,
        is_active=payload.is_active,
        facility_id=current_db_user.facility_id,
    )
    await _audit(db, current_db_user, "rooms", before, _room_dict(room))
    return RoomOut.model_validate(room).model_dump(mode="json")

 
# ---------------- GET DEPARTMENT ----------------
@router.get("/{department_id}")
async def get_department(
    department_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    dept = await service.get_department(
        db, department_id, current_db_user.facility_id
    )
    return DepartmentOut.model_validate(dept).model_dump(mode="json")
 
 
# ---------------- UPDATE DEPARTMENT ----------------
@router.patch("/{department_id}", dependencies=[Depends(require_roles("admin"))])
async def update_department(
    department_id: uuid.UUID,
    payload: DepartmentUpdate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    before = _department_dict(await service.get_department(db, department_id, current_db_user.facility_id))
    dept = await service.update_department(
        db,
        department_id,
        name=payload.name,
        name_hi=payload.name_hi,
        update_name_hi="name_hi" in payload.model_fields_set,
        code=payload.code,
        is_active=payload.is_active,
        takes_appointments=payload.takes_appointments,
        facility_id=current_db_user.facility_id,
    )
    await _audit(db, current_db_user, "departments", before, _department_dict(dept))
    return DepartmentOut.model_validate(dept).model_dump(mode="json")
