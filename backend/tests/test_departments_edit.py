"""Correcting a department or room, and the record of who did it."""
import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.audit.models import AuditLog
from app.departments import router as departments
from app.departments import service
from app.departments.schemas import DepartmentUpdate, RoomUpdate
from app.users.models import Facility

pytestmark = pytest.mark.asyncio


async def _log(db, resource_id):
    return (await db.execute(select(AuditLog).where(AuditLog.resource_id == resource_id))).scalars().all()


async def test_a_department_is_renamed_and_its_hindi_name_cleared(db, seed):
    dept, _room, admin = seed
    dept.name, dept.name_hi, dept.code = "Cardiolgy", "हृदय", "CARD"
    await db.flush()
    before_code = dept.code

    out = await departments.update_department(
        dept.id, DepartmentUpdate(name="Cardiology", name_hi=None), current_db_user=admin, db=db)
    assert (out["name"], out["name_hi"], out["code"]) == ("Cardiology", None, before_code)
    [entry] = await _log(db, dept.id)
    assert entry.user_id == admin.id
    assert entry.old_value == {"name": "Cardiolgy", "name_hi": "हृदय"}
    assert entry.new_value == {"name": "Cardiology", "name_hi": None}

    await departments.update_department(dept.id, DepartmentUpdate(name="Cardiology"), current_db_user=admin, db=db)
    assert len(await _log(db, dept.id)) == 1, "a save that changed nothing is not a change"


async def test_turning_appointments_off_is_saved_and_recorded(db, seed):
    dept, _room, admin = seed
    out = await departments.update_department(
        dept.id, DepartmentUpdate(takes_appointments=False), current_db_user=admin, db=db)
    assert (out["takes_appointments"], out["is_active"]) == (False, True)
    [entry] = await _log(db, dept.id)
    assert entry.new_value == {"takes_appointments": False}


async def test_a_room_is_renamed(db, seed):
    _dept, room, admin = seed
    out = await departments.update_room(
        room.id, RoomUpdate(room_number="OPD Room 1"), current_db_user=admin, db=db)
    assert out["room_number"] == "OPD Room 1"
    [entry] = await _log(db, room.id)
    assert entry.new_value == {"room_number": "OPD Room 1"}


async def test_another_facilitys_department_is_not_found(db, seed):
    dept, room, admin = seed
    facility = Facility(id=uuid.uuid4(), code=f"X{uuid.uuid4().hex[:5]}", name="Elsewhere", state_code="BR")
    db.add(facility)
    await db.flush()
    stranger = SimpleNamespace(id=admin.id, facility_id=facility.id)
    for call in (
        departments.update_department(dept.id, DepartmentUpdate(name="Mine now"), current_db_user=stranger, db=db),
        departments.update_room(room.id, RoomUpdate(room_number="9"), current_db_user=stranger, db=db),
    ):
        with pytest.raises(HTTPException) as refused:
            await call
        assert refused.value.status_code == 404


async def test_two_open_departments_cannot_share_a_name(db, seed):
    dept, _room, admin = seed
    dept.name, dept.code = "Cardiology", "CARD"
    await db.flush()

    with pytest.raises(HTTPException) as refused:
        await service.create_department(db, " cardiology ", "CARD2", admin.facility_id)
    assert (refused.value.status_code, "Cardiology" in str(refused.value.detail).title()) == (409, True)

    dept.is_active = False
    await db.flush()
    second = await service.create_department(db, "Cardiology", "CARD2", admin.facility_id)
    assert second.code == "CARD2"
    with pytest.raises(HTTPException) as refused:
        await departments.update_department(
            dept.id, DepartmentUpdate(is_active=True), current_db_user=admin, db=db)
    assert refused.value.status_code == 409
