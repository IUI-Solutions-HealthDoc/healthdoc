"""An HOD's kitchen, laundry, housekeeping and equipment screens cover only
their own department (owner decision, 15 Dec 2026; QA Dec 2026 found every
ward in the hospital on them).

Pinned: a ward or machine of another department, or of none, is absent from
an HOD's lists and 404 to their writes; an HOD with no department sees
nothing rather than everything; an account that is also a nurse or admin keeps
the facility-wide view; and the admin assigns departments, within the
facility only.
"""

import uuid

import pytest
from fastapi import HTTPException

from app.departments.models import Department
from app.dietary import router as dietary
from app.dietary.service import ward_today
from app.equipment import router as equipment_router
from app.housekeeping import router as housekeeping
from app.laundry import router as laundry
from app.users.models import Facility
from app.wards import router as wards
from tests.test_dietary_laundry_housekeeping import _admitted, _key

pytestmark = pytest.mark.asyncio


class _Caller:
    def __init__(self, facility_id, user_id, roles, department_id=None):
        self.facility_id, self.id, self.roles = facility_id, user_id, roles
        self.department_id = department_id


async def _two_wards(db, seed):
    """Ward A in the seeded department, ward B in another one."""
    dept, _room, doctor = seed
    admin, ward_a, bed_a, admission_a = await _admitted(db, seed, bed_number="1")
    _admin, ward_b, bed_b, admission_b = await _admitted(db, seed, bed_number="2")
    other = Department(id=uuid.uuid4(), code="ORTH", name="Ortho", facility_id=dept.facility_id, is_active=True)
    db.add(other)
    await db.flush()
    await wards.set_ward_department(ward_a.id, wards.WardDepartmentChange(department_id=dept.id, reason="Set up"),
                                    current_db_user=admin, idempotency_key=_key(), db=db)
    await wards.set_ward_department(ward_b.id, wards.WardDepartmentChange(department_id=other.id, reason="Set up"),
                                    current_db_user=admin, idempotency_key=_key(), db=db)
    hod = _Caller(dept.facility_id, doctor.id, ["doctor", "hod"], dept.id)
    return admin, hod, (ward_a, bed_a, admission_a), (ward_b, bed_b, admission_b), other


async def test_an_hod_lists_only_their_own_departments_wards(db, seed):
    admin, hod, (ward_a, _bed_a, adm_a), (ward_b, _bed_b, adm_b), _other = await _two_wards(db, seed)

    mine = {loc.ward_id for loc in await wards.list_locations(current_db_user=hod, db=db)}
    assert ward_a.id in mine and ward_b.id not in mine

    board = await dietary.kitchen_board(current_db_user=hod, db=db, service_date=ward_today(), ward_id=None)
    assert {row.admission_id for row in board.rows} == {adm_a.id}

    # The facility-wide view is untouched for an admin.
    everything = {loc.ward_id for loc in await wards.list_locations(current_db_user=admin, db=db)}
    assert {ward_a.id, ward_b.id} <= everything


async def test_an_hod_who_is_also_a_nurse_keeps_the_whole_floor(db, seed):
    _admin, hod, (ward_a, *_), (ward_b, *_), _other = await _two_wards(db, seed)
    nurse_hod = _Caller(hod.facility_id, hod.id, ["hod", "nurse"], hod.department_id)
    seen = {loc.ward_id for loc in await wards.list_locations(current_db_user=nurse_hod, db=db)}
    assert {ward_a.id, ward_b.id} <= seen


async def test_an_hod_with_no_department_sees_nothing(db, seed):
    _admin, hod, *_ = await _two_wards(db, seed)
    lost = _Caller(hod.facility_id, hod.id, ["hod"], None)
    assert await wards.list_locations(current_db_user=lost, db=db) == []
    assert await housekeeping.list_tasks(current_db_user=lost, db=db, state="open", ward_id=None) == []


async def test_an_hod_cannot_act_on_another_departments_ward(db, seed):
    _admin, hod, (ward_a, bed_a, _), (ward_b, bed_b, _), _other = await _two_wards(db, seed)

    with pytest.raises(HTTPException) as refused:
        await housekeeping.raise_task(
            housekeeping.TaskCreate(ward_id=ward_b.id, bed_id=bed_b.id, task_type="spill"),
            current_db_user=hod, idempotency_key=_key(), db=db,
        )
    assert refused.value.status_code == 404

    with pytest.raises(HTTPException) as refused:
        await laundry.collect_linen(
            laundry.BatchCreate(ward_id=ward_b.id, source="ward", items=[{"item_type": "bed_sheet", "quantity": 2}]),
            current_db_user=hod, idempotency_key=_key(), db=db,
        )
    assert refused.value.status_code == 404

    own = await housekeeping.raise_task(
        housekeeping.TaskCreate(ward_id=ward_a.id, bed_id=bed_a.id, task_type="spill"),
        current_db_user=hod, idempotency_key=_key(), db=db,
    )
    listed = await housekeeping.list_tasks(current_db_user=hod, db=db, state="open", ward_id=None)
    assert own.id in {task.id for task in listed}
    assert all(task.ward_id == ward_a.id for task in listed)


async def test_a_ward_cannot_be_given_another_facilitys_department(db, seed):
    admin, _hod, (ward_a, *_), *_ = await _two_wards(db, seed)
    facility = Facility(id=uuid.uuid4(), code=f"X{uuid.uuid4().hex[:5]}", name="Elsewhere", state_code="BR")
    db.add(facility)
    await db.flush()
    foreign = Department(id=uuid.uuid4(), code="GEN", name="General", facility_id=facility.id, is_active=True)
    db.add(foreign)
    await db.flush()
    with pytest.raises(HTTPException) as refused:
        await wards.set_ward_department(ward_a.id, wards.WardDepartmentChange(department_id=foreign.id, reason="Set up"),
                                        current_db_user=admin, idempotency_key=_key(), db=db)
    assert refused.value.status_code == 404
    cleared = await wards.set_ward_department(ward_a.id, wards.WardDepartmentChange(department_id=None, reason="Shared ward"),
                                              current_db_user=admin, idempotency_key=_key(), db=db)
    assert cleared.department_id is None


async def test_natural_bed_sort_key_orders_prefixed_beds_before_numeric_outliers():
    from app.wards.scope import natural_bed_sort_key

    beds = ["3", "F-10", "223", "F-01", "F-02", "F-20"]
    assert sorted(beds, key=natural_bed_sort_key) == ["F-01", "F-02", "F-10", "F-20", "3", "223"]


async def test_dual_role_doctor_hod_can_list_all_wards_for_clinical_disposition(db, seed):
    _admin, hod_doctor, (ward_a, *_), (ward_b, *_), _other = await _two_wards(db, seed)

    # Default ward scope stays strictly department-scoped for an HOD.
    default_ids = {
        w.id for w in await wards.list_wards(current_db_user=hod_doctor, active_only=True, scope="default", db=db)
    }
    assert ward_a.id in default_ids
    assert ward_b.id not in default_ids

    # Clinical disposition passes scope="all": a dual-role doctor+hod sees all active facility wards.
    all_ids = {
        w.id for w in await wards.list_wards(current_db_user=hod_doctor, active_only=True, scope="all", db=db)
    }
    assert {ward_a.id, ward_b.id} <= all_ids

    # A pure HOD without doctor role stays department-scoped even if scope="all" is passed.
    pure_hod = _Caller(hod_doctor.facility_id, hod_doctor.id, ["hod"], hod_doctor.department_id)
    pure_ids = {
        w.id for w in await wards.list_wards(current_db_user=pure_hod, active_only=True, scope="all", db=db)
    }
    assert ward_a.id in pure_ids
    assert ward_b.id not in pure_ids


async def test_an_hod_sees_and_reports_only_their_departments_machines(db, seed):
    admin, hod, _a, _b, other = await _two_wards(db, seed)

    def _create(name, department_id):
        return equipment_router.register_equipment(
            equipment_router.EquipmentCreate(name=name, category="monitoring", department_id=department_id),
            current_db_user=admin, idempotency_key=_key(), db=db,
        )

    ours = await _create("Monitor A", hod.department_id)
    theirs = await _create("Monitor B", other.id)
    shared = await _create("Generator", None)

    listed = {item.id for item in await equipment_router.list_equipment(current_db_user=hod, db=db, status=None)}
    assert listed == {ours.id}
    admin_listed = {item.id for item in await equipment_router.list_equipment(current_db_user=admin, db=db, status=None)}
    assert {ours.id, theirs.id, shared.id} <= admin_listed

    with pytest.raises(HTTPException) as refused:
        await equipment_router.change_equipment_status(
            theirs.id, equipment_router.StatusChange(status="down", reason="Screen dead"),
            current_db_user=hod, idempotency_key=_key(), db=db,
        )
    assert refused.value.status_code == 404

    moved = await equipment_router.set_equipment_department(
        shared.id, equipment_router.EquipmentDepartmentChange(department_id=hod.department_id),
        current_db_user=admin, db=db,
    )
    assert moved.department_id == hod.department_id
    listed = {item.id for item in await equipment_router.list_equipment(current_db_user=hod, db=db, status=None)}
    assert listed == {ours.id, shared.id}
