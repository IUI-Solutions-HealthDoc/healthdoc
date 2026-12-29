"""Pending lab orders on the HOD dashboard, tested against the service layer.

The department that ORDERED a test is what the HOD needs. lab_order_items
carries a department only when the ordering screen supplies one, which the
doctor's order form did not, so the panel read 0 while tests sat Placed
(QA Dec 2026). The visit's department, then the ordering doctor's, stand in.
"""
import uuid
from datetime import UTC, datetime

import pytest

from pydantic import ValidationError

from app.common.enums import OrderStatus
from app.departments.models import Department
from app.opd.models import Encounter, Visit
from app.orders import service as orders_service
from app.orders.models import Order
from app.orders.schemas import PrescriptionItemCreate
from app.pathology.models import LabOrderItem
from app.patients.models import Patient
from app.queue import service
from app.users.models import Facility, User

pytestmark = pytest.mark.asyncio


async def _make_facility_and_department(db):
    facility_id = uuid.uuid4()
    department_id = uuid.uuid4()
    db.add(Facility(id=facility_id, code=f"F{uuid.uuid4().hex[:4]}", name="Test Facility", state_code="TS"))
    db.add(Department(id=department_id, code=f"D{uuid.uuid4().hex[:4]}", name="Test Dept", facility_id=facility_id))
    await db.flush()
    return facility_id, department_id


async def _doctor(db, facility_id, department_id=None):
    user = User(
        id=uuid.uuid4(), facility_id=facility_id, keycloak_sub=f"sub-{uuid.uuid4().hex[:10]}",
        username=f"doc{uuid.uuid4().hex[:6]}", email=f"{uuid.uuid4().hex[:6]}@example.com",
        full_name="Dr Priya Agarwal", department_id=department_id, is_active=True,
    )
    db.add(user)
    await db.flush()
    return user


async def _lab_order(db, facility_id, doctor, *, visit_department_id=None):
    patient = Patient(
        id=uuid.uuid4(), facility_id=facility_id, full_name="Aastha", sex="female", age_years=24,
        uhid=f"IN-TS-{uuid.uuid4().hex[:8]}", identity_path="demographics_only", created_by=doctor.id,
    )
    visit = Visit(
        id=uuid.uuid4(), facility_id=facility_id, patient_id=patient.id, visit_number=f"V{uuid.uuid4().hex[:10]}",
        visit_type="opd", visit_date=datetime.now(UTC), department_id=visit_department_id, created_by=doctor.id,
    )
    db.add_all([patient, visit])
    await db.flush()
    encounter = Encounter(
        id=uuid.uuid4(), visit_id=visit.id, facility_id=facility_id, provider_user_id=doctor.id,
        started_at=datetime.now(UTC), created_by=doctor.id,
    )
    db.add(encounter)
    await db.flush()
    order = Order(
        id=uuid.uuid4(), order_number=f"O{uuid.uuid4().hex[:10]}", encounter_id=encounter.id,
        facility_id=facility_id, patient_id=patient.id, order_type="lab", priority="routine",
        status="placed", ordered_at=datetime.now(UTC), created_by=doctor.id,
    )
    db.add(order)
    await db.flush()
    return order


def _item(order, name, status=OrderStatus.PLACED.value, department_id=None, created_by=None):
    return LabOrderItem(
        id=uuid.uuid4(), order_id=order.id, accession_number=f"LAB-{uuid.uuid4().hex[:8]}",
        test_name=name, sample_type="blood", department_id=department_id, status=status,
        created_by=created_by or order.created_by,
    )


async def test_pending_lab_orders_excludes_completed_released_and_cancelled(db):
    facility_id, department_id = await _make_facility_and_department(db)
    doctor = await _doctor(db, facility_id, department_id)
    order = await _lab_order(db, facility_id, doctor)
    db.add_all([
        _item(order, "CBC"),
        _item(order, "Lipid Profile", OrderStatus.IN_PROGRESS.value),
        _item(order, "Blood Sugar", OrderStatus.COMPLETED.value),
        _item(order, "Thyroid", "released"),
        _item(order, "Urine Test", OrderStatus.CANCELLED.value),
    ])
    await db.flush()

    result = await service.get_pending_lab_orders(db, department_id, facility_id)
    assert {item["test_name"] for item in result} == {"CBC", "Lipid Profile"}


async def test_order_with_no_item_department_counts_for_the_ordering_doctors_department(db):
    """The reported case: Widal Test ordered from General Medicine, item has no department."""
    facility_id, gen_med = await _make_facility_and_department(db)
    doctor = await _doctor(db, facility_id, gen_med)
    order = await _lab_order(db, facility_id, doctor)
    db.add(_item(order, "Widal Test"))
    await db.flush()

    result = await service.get_pending_lab_orders(db, gen_med, facility_id)
    assert [item["test_name"] for item in result] == ["Widal Test"]
    # The head of department follows up a patient, not an accession number.
    patient = await db.get(Patient, order.patient_id)
    assert (result[0]["patient_name"], result[0]["patient_identifier"]) == ("Aastha", patient.uhid)


async def test_visit_department_wins_over_the_doctors_home_department(db):
    facility_id, dept_a = await _make_facility_and_department(db)
    dept_b = uuid.uuid4()
    db.add(Department(id=dept_b, code=f"D{uuid.uuid4().hex[:4]}", name="Paediatrics", facility_id=facility_id))
    await db.flush()
    doctor = await _doctor(db, facility_id, dept_a)
    order = await _lab_order(db, facility_id, doctor, visit_department_id=dept_b)
    db.add(_item(order, "CBC"))
    await db.flush()

    assert [i["test_name"] for i in await service.get_pending_lab_orders(db, dept_b, facility_id)] == ["CBC"]
    assert await service.get_pending_lab_orders(db, dept_a, facility_id) == []


async def test_pending_lab_orders_scoped_by_department(db):
    facility_id, dept_a = await _make_facility_and_department(db)
    dept_b = uuid.uuid4()
    db.add(Department(id=dept_b, code=f"D{uuid.uuid4().hex[:4]}", name="Other", facility_id=facility_id))
    await db.flush()
    doctor = await _doctor(db, facility_id)
    order = await _lab_order(db, facility_id, doctor)
    db.add_all([_item(order, "CBC", department_id=dept_a), _item(order, "Other Dept Lab Work", department_id=dept_b)])
    await db.flush()

    result = await service.get_pending_lab_orders(db, dept_a, facility_id)
    assert [item["test_name"] for item in result] == ["CBC"]


async def test_pending_lab_orders_empty_when_nothing_pending(db):
    facility_id, department_id = await _make_facility_and_department(db)
    result = await service.get_pending_lab_orders(db, department_id, facility_id)
    assert result == []


async def test_pending_lab_orders_rejects_wrong_facility(db):
    facility_id, department_id = await _make_facility_and_department(db)
    other_facility_id = uuid.uuid4()

    with pytest.raises(Exception) as exc_info:
        await service.get_pending_lab_orders(db, department_id, other_facility_id)
    assert "404" in str(exc_info.value) or "not found" in str(exc_info.value).lower()


async def test_an_order_list_names_what_was_ordered(db):
    """A doctor who came back to a consultation read "Lab order" and no test name (29 Dec 2026)."""
    facility_id, department_id = await _make_facility_and_department(db)
    doctor = await _doctor(db, facility_id, department_id)
    order = await _lab_order(db, facility_id, doctor, visit_department_id=department_id)
    first = _item(order, "Serum iron", created_by=doctor.id)
    db.add(first)
    await db.flush()
    named = await orders_service.ordered_items(db, [order.id, uuid.uuid4()])
    assert named == {order.id: {"item_name": "Serum iron", "accession_number": first.accession_number}}
    assert await orders_service.ordered_items(db, []) == {}


@pytest.mark.parametrize("days", [0, -5, 366])
async def test_a_course_lasts_one_day_to_one_year(days):
    with pytest.raises(ValidationError):
        PrescriptionItemCreate(medicine_name="Amoxicillin 250mg", dosage="1 capsule", duration_days=days)
