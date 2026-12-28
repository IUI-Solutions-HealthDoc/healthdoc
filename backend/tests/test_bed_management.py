"""Beds can be added to a ward and taken out of service (QA 10 Oct 2026).

No API, screen or seed created beds, so a new facility's wards had none and
nobody could be admitted.
"""
import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select

from app.admissions.models import Ward
from app.audit.models import AuditLog
from app.departments.models import Department
from app.users.models import Facility, User
from app.wards import router as wards

pytestmark = pytest.mark.asyncio


async def _ward(db):
    facility = Facility(id=uuid.uuid4(), name="Bed DH", code=f"B{uuid.uuid4().hex[:5].upper()}", state_code="DL")
    db.add(facility)
    await db.flush()
    admin = User(id=uuid.uuid4(), facility_id=facility.id, keycloak_sub=f"s-{uuid.uuid4().hex[:8]}",
                 username=f"a-{uuid.uuid4().hex[:8]}", full_name="Admin", is_active=True)
    db.add(admin)
    ward = Ward(id=uuid.uuid4(), name="General", facility_id=facility.id, is_active=True)
    db.add(ward)
    await db.flush()
    return ward, SimpleNamespace(id=admin.id, facility_id=facility.id)


def _key():
    return uuid.uuid4().hex


async def _add(db, ward, admin, number, key=None):
    return await wards.add_bed(ward.id, wards.BedCreate(bed_number=number), current_db_user=admin,
                               idempotency_key=key or _key(), db=db)


async def test_a_retried_add_makes_one_bed(db):
    ward, admin = await _ward(db)
    key = _key()
    first = await _add(db, ward, admin, " a-1 ", key)
    again = await _add(db, ward, admin, " a-1 ", key)
    assert (first.bed_number, first.status, again.id) == ("A-1", "vacant", first.id)


async def test_a_number_the_ward_already_has_is_refused_not_added(db):
    """"Bed TEST-01 added" was shown over a TEST-01 that stayed out of service."""
    ward, admin = await _ward(db)
    bed = await _add(db, ward, admin, "TEST-01")
    await wards.change_bed_status(
        bed.id, wards.BedStatusChange(status="maintenance", reason="Broken rail"), current_db_user=admin, db=db)
    with pytest.raises(HTTPException) as refused:
        await _add(db, ward, admin, "test-01")
    assert refused.value.status_code == 409
    assert refused.value.detail["code"] == "bed_number_taken"
    assert "out of service" in refused.value.detail["message"]


@pytest.mark.parametrize("alike", ["F-003", "F-3", "f-0003"])
async def test_leading_zeros_do_not_make_another_bed(db, alike):
    ward, admin = await _ward(db)
    await _add(db, ward, admin, "F-03")
    with pytest.raises(HTTPException) as refused:
        await _add(db, ward, admin, alike)
    assert refused.value.detail["code"] == "bed_number_taken" and "F-03" in refused.value.detail["message"]
    thirty = await _add(db, ward, admin, "F-30")
    assert thirty.bed_number == "F-30", "zeros at the end count"
    with pytest.raises(HTTPException):
        await wards.rename_bed(ward.id, thirty.id, wards.BedRenameRequest(bed_number=alike),
                               current_db_user=admin, db=db)


async def test_a_ward_changes_department_with_a_reason_and_names_in_the_audit(db):
    ward, admin = await _ward(db)
    emergency, medicine, closed = (
        Department(id=uuid.uuid4(), code=code, name=name, facility_id=ward.facility_id, is_active=active)
        for code, name, active in (("ED", "Emergency", True), ("GM", "General Medicine", True), ("OLD", "Old", False)))
    db.add_all([emergency, medicine, closed])
    ward.department_id = emergency.id
    await db.flush()

    async def move(department, key):
        return await wards.set_ward_department(
            ward.id, wards.WardDepartmentChange(department_id=department.id, reason="Shared with medicine"),
            current_db_user=admin, idempotency_key=key, db=db)

    with pytest.raises(ValidationError):
        wards.WardDepartmentChange(department_id=medicine.id)
    with pytest.raises(HTTPException) as refused:
        await move(closed, _key())
    assert refused.value.detail["code"] == "invalid_department"

    key = _key()
    assert (await move(medicine, key)).department_id == medicine.id
    assert (await move(medicine, key)).department_id == medicine.id
    [entry] = (await db.execute(select(AuditLog).where(AuditLog.resource_id == ward.id))).scalars().all()
    assert (entry.old_value["department"], entry.new_value["department"]) == ("Emergency", "General Medicine")
    assert entry.reason == "Shared with medicine"


async def test_another_facilitys_ward_is_not_found(db):
    ward, _ = await _ward(db)
    _, other_admin = await _ward(db)
    with pytest.raises(HTTPException) as refused:
        await _add(db, ward, other_admin, "1")
    assert refused.value.status_code == 404


async def test_a_bed_goes_out_of_service_and_back_with_a_reason(db):
    ward, admin = await _ward(db)
    bed = await _add(db, ward, admin, "7")
    out = await wards.change_bed_status(
        bed.id, wards.BedStatusChange(status="maintenance", reason="Broken rail"), current_db_user=admin, db=db)
    assert out.status == "maintenance"
    back = await wards.change_bed_status(
        bed.id, wards.BedStatusChange(status="vacant", reason="Rail fixed"), current_db_user=admin, db=db)
    assert back.status == "vacant"
