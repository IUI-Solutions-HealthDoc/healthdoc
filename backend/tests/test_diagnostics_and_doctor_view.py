"""Diagnostic test list (0106), the doctor's own-patients view, and admin rosters.

What must hold: an outsourced test names its partner; an item placed for a
listed test records where it goes, and a later change to the list does not
rewrite it; the register counts in-house and outsourced separately; a doctor
sees only their own patients with what they prescribed and ordered, counted per
day; another facility's records do not exist for the caller; an administrator
can now assign and read the whole hospital's roster.
"""

import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.diagnostics import router as diagnostics
from app.diagnostics.service import resolve_processing
from app.doctor_view import router as doctor_view
from app.opd.models import Diagnosis, Encounter, Visit
from app.orders.models import Order, Prescription, PrescriptionItem
from app.pathology.models import LabOrderItem
from app.patients.models import Patient
from app.queue import service as queue_service
from app.queue.models import Roster
from app.radiology.models import RadiologyOrderItem
from app.users.models import Facility, User

pytestmark = pytest.mark.asyncio


class _Caller:
    def __init__(self, facility_id, user_id, roles, department_id=None):
        self.facility_id, self.id, self.roles, self.department_id = facility_id, user_id, roles, department_id


def _key() -> str:
    return str(uuid.uuid4())


async def _test(db, caller, **fields):
    body = {"code": "CBC", "name": "Complete Blood Count", "category": "pathology", "sample_type": "blood"} | fields
    return await diagnostics.create_test(
        diagnostics.TestCreate(**body), current_db_user=caller, idempotency_key=_key(), db=db,
    )


async def _encounter(db, facility_id, doctor_id, *, name="Ramesh Kumar", when=None, visit_type="opd"):
    patient = Patient(
        id=uuid.uuid4(), facility_id=facility_id, full_name=name, sex="male", age_years=41,
        uhid=f"IN-TS-DV-{uuid.uuid4().hex[:8]}", identity_path="demographics_only", created_by=doctor_id,
    )
    visit = Visit(
        id=uuid.uuid4(), facility_id=facility_id, patient_id=patient.id, visit_number=f"V{uuid.uuid4().hex[:10]}",
        visit_type=visit_type, visit_date=when or datetime.now(UTC), created_by=doctor_id,
    )
    db.add_all([patient, visit])
    await db.flush()
    encounter = Encounter(
        id=uuid.uuid4(), visit_id=visit.id, facility_id=facility_id, provider_user_id=doctor_id,
        chief_complaint="fever for three days", started_at=when or datetime.now(UTC), created_by=doctor_id,
    )
    db.add(encounter)
    await db.flush()
    return patient, encounter


async def _order(db, encounter, patient, doctor_id, order_type):
    order = Order(
        id=uuid.uuid4(), order_number=f"O{uuid.uuid4().hex[:10]}", encounter_id=encounter.id,
        facility_id=encounter.facility_id, patient_id=patient.id, order_type=order_type, priority="routine",
        status="placed", ordered_at=encounter.started_at, created_by=doctor_id,
    )
    db.add(order)
    await db.flush()
    return order


# ---------------------------------------------------------------- the test list


async def test_an_outsourced_test_must_name_its_partner(db, seed):
    dept, _room, admin = seed
    caller = _Caller(dept.facility_id, admin.id, ["admin"])
    with pytest.raises(HTTPException) as refused:
        await _test(db, caller, code="VITD", name="Vitamin D", processing="outsourced")
    assert refused.value.status_code == 422
    assert refused.value.detail["code"] == "partner_required"

    row = await _test(db, caller, code="vitd", name="Vitamin D", processing="outsourced",
                      partner_lab="Dr Lal PathLabs, Mathura", price=Decimal("1200"))
    assert (row.code, row.processing, row.partner_lab, row.price) == ("VITD", "outsourced", "Dr Lal PathLabs, Mathura", "1200.00")


async def test_imaging_needs_a_modality_and_pathology_has_none(db, seed):
    dept, _room, admin = seed
    caller = _Caller(dept.facility_id, admin.id, ["admin"])
    with pytest.raises(HTTPException) as refused:
        await _test(db, caller, code="XRC", name="X-ray chest PA", category="radiology")
    assert refused.value.detail["code"] == "modality_required"
    row = await _test(db, caller, code="XRC", name="X-ray chest PA", category="radiology", modality="xray")
    # A sample type on an imaging study is dropped, not stored.
    assert (row.modality, row.sample_type) == ("xray", None)


async def test_a_duplicate_code_is_refused_in_any_case(db, seed):
    dept, _room, admin = seed
    caller = _Caller(dept.facility_id, admin.id, ["admin"])
    await _test(db, caller)
    with pytest.raises(HTTPException) as refused:
        await _test(db, caller, code="cbc")
    assert refused.value.detail["code"] == "duplicate_code"


async def test_switching_a_test_in_house_clears_the_partner(db, seed):
    dept, _room, admin = seed
    caller = _Caller(dept.facility_id, admin.id, ["admin"])
    row = await _test(db, caller, code="TSH", name="TSH", processing="outsourced", partner_lab="SRL")
    updated = await diagnostics.update_test(
        row.id, diagnostics.TestUpdate(processing="in_house"), current_db_user=caller, db=db,
    )
    assert (updated.processing, updated.partner_lab) == ("in_house", None)


async def test_another_facilitys_test_does_not_exist(db, seed):
    dept, _room, admin = seed
    row = await _test(db, _Caller(dept.facility_id, admin.id, ["admin"]))
    other = Facility(id=uuid.uuid4(), code=f"O{uuid.uuid4().hex[:5]}", name="Other", state_code="BR")
    db.add(other)
    await db.flush()
    stranger = _Caller(other.id, admin.id, ["admin"])
    with pytest.raises(HTTPException) as refused:
        await diagnostics.update_test(row.id, diagnostics.TestUpdate(name="x"), current_db_user=stranger, db=db)
    assert refused.value.status_code == 404
    assert await diagnostics.list_tests(current_db_user=stranger, db=db, category=None, include_inactive=True) == []


async def test_processing_resolves_by_code_then_by_name_and_defaults_in_house(db, seed):
    dept, _room, admin = seed
    caller = _Caller(dept.facility_id, admin.id, ["admin"])
    await _test(db, caller, code="USGA", name="USG Whole Abdomen", category="radiology", modality="usg",
                processing="outsourced", partner_lab="Krishna Imaging")
    by_code = await resolve_processing(db, dept.facility_id, category="radiology", code="usga")
    by_name = await resolve_processing(db, dept.facility_id, category="radiology", name="usg whole abdomen")
    unknown = await resolve_processing(db, dept.facility_id, category="radiology", name="MRI brain")
    wrong_bench = await resolve_processing(db, dept.facility_id, category="pathology", code="USGA")
    assert (by_code.processing, by_code.partner_lab) == ("outsourced", "Krishna Imaging")
    assert by_name == by_code
    assert unknown.processing == wrong_bench.processing == "in_house"


# ---------------------------------------------------------------- the register


async def test_the_register_counts_in_house_and_outsourced_with_patient_and_doctor(db, seed):
    dept, _room, doctor = seed
    patient, encounter = await _encounter(db, dept.facility_id, doctor.id)
    lab = await _order(db, encounter, patient, doctor.id, "lab")
    rad = await _order(db, encounter, patient, doctor.id, "radiology")
    db.add_all([
        LabOrderItem(id=uuid.uuid4(), order_id=lab.id, accession_number=f"L{uuid.uuid4().hex[:8]}", test_name="CBC",
                     sample_type="blood", status="released", processing="in_house", created_by=doctor.id),
        LabOrderItem(id=uuid.uuid4(), order_id=lab.id, accession_number=f"L{uuid.uuid4().hex[:8]}", test_name="Vitamin D",
                     sample_type="blood", status="placed", processing="outsourced", partner_lab="SRL", created_by=doctor.id),
        RadiologyOrderItem(id=uuid.uuid4(), order_id=rad.id, accession_number=f"R{uuid.uuid4().hex[:8]}", modality="xray",
                           scan_type="X-ray chest PA", status="released", processing="in_house", created_by=doctor.id),
    ])
    await db.flush()
    caller = _Caller(dept.facility_id, doctor.id, ["admin"])
    today = datetime.now(UTC).date()
    out = await diagnostics.diagnostic_register(
        current_db_user=caller, db=db, date_from=today - timedelta(days=1), date_to=today + timedelta(days=1),
        category=None, processing=None,
    )
    s = out.summary
    assert (s.total, s.in_house, s.outsourced, s.pending, s.completed) == (3, 2, 1, 1, 2)
    assert s.by_category == {"pathology": 2, "radiology": 1}
    assert s.by_modality == {"xray": 1}
    assert s.by_partner == {"SRL": 1}
    assert {i.patient_name for i in out.items} == {"Ramesh Kumar"}
    assert {i.ordered_by_name for i in out.items} == {"Dr. Test"}

    outsourced_only = await diagnostics.diagnostic_register(
        current_db_user=caller, db=db, date_from=today - timedelta(days=1), date_to=today + timedelta(days=1),
        category=None, processing="outsourced",
    )
    assert [i.test_name for i in outsourced_only.items] == ["Vitamin D"]


# ---------------------------------------------------------------- doctor's own patients


async def _consultation(db, dept, doctor, *, name, when):
    patient, encounter = await _encounter(db, dept.facility_id, doctor.id, name=name, when=when)
    db.add(Diagnosis(id=uuid.uuid4(), encounter_id=encounter.id, facility_id=dept.facility_id, icd_code="A01.0",
                     icd_version="icd10", diagnosis_text="Typhoid fever", diagnosis_type="provisional",
                     is_primary=True, created_by=doctor.id))
    rx = Prescription(id=uuid.uuid4(), encounter_id=encounter.id, facility_id=dept.facility_id,
                      patient_id=patient.id, created_by=doctor.id)
    db.add(rx)
    await db.flush()
    db.add(PrescriptionItem(id=uuid.uuid4(), prescription_id=rx.id, medicine_name="Tab Paracetamol 650",
                            dosage="1 tab", frequency="1-1-1", duration_days=5, route="oral"))
    order = await _order(db, encounter, patient, doctor.id, "lab")
    db.add(LabOrderItem(id=uuid.uuid4(), order_id=order.id, accession_number=f"L{uuid.uuid4().hex[:8]}",
                        test_name="Widal", sample_type="blood", status="placed", processing="outsourced",
                        partner_lab="SRL", created_by=doctor.id))
    await db.flush()
    return patient


async def test_a_doctor_sees_their_patients_prescriptions_and_daily_counts(db, seed):
    dept, _room, doctor = seed
    now = datetime.now(UTC)
    await _consultation(db, dept, doctor, name="Sita Devi", when=now)
    await _consultation(db, dept, doctor, name="Mohan Lal", when=now - timedelta(days=1))
    colleague = User(id=uuid.uuid4(), keycloak_sub=str(uuid.uuid4()), username=f"c{uuid.uuid4().hex[:6]}",
                     full_name="Dr. Colleague", facility_id=dept.facility_id, is_active=True)
    db.add(colleague)
    await db.flush()
    await _consultation(db, dept, colleague, name="Not Mine", when=now)

    caller = _Caller(dept.facility_id, doctor.id, ["doctor"])
    out = await doctor_view.my_patients(
        current_db_user=caller, db=db, date_from=(now - timedelta(days=2)).date(),
        date_to=(now + timedelta(days=1)).date(), doctor_user_id=None,
    )
    assert {p.patient_name for p in out.patients} == {"Sita Devi", "Mohan Lal"}
    seen = out.patients[0]
    assert seen.visit_id is not None
    assert seen.diagnoses == ["Typhoid fever"]
    assert [(m.medicine_name, m.frequency, m.duration_days) for m in seen.medicines] == [("Tab Paracetamol 650", "1-1-1", 5)]
    assert [(d.name, d.processing, d.partner_lab) for d in seen.diagnostics] == [("Widal", "outsourced", "SRL")]
    t = out.totals
    assert (t.patients, t.opd, t.prescriptions, t.medicines, t.lab_tests, t.outsourced) == (2, 2, 2, 2, 2, 2)
    assert sum(d.patients for d in out.daily) == 2
    assert len(out.daily) == 4


async def test_a_doctor_cannot_ask_for_a_colleagues_patients(db, seed):
    dept, _room, doctor = seed
    caller = _Caller(dept.facility_id, doctor.id, ["doctor"])
    with pytest.raises(HTTPException) as refused:
        await doctor_view.my_patients(current_db_user=caller, db=db, date_from=None, date_to=None,
                                      doctor_user_id=uuid.uuid4())
    assert refused.value.status_code == 403


async def test_an_admin_may_pick_a_doctor_but_not_another_facilitys(db, seed):
    dept, _room, doctor = seed
    await _consultation(db, dept, doctor, name="Sita Devi", when=datetime.now(UTC))
    admin = _Caller(dept.facility_id, uuid.uuid4(), ["admin"])
    out = await doctor_view.my_patients(current_db_user=admin, db=db, date_from=None, date_to=None,
                                        doctor_user_id=doctor.id)
    assert out.doctor.name == "Dr. Test"
    assert [d.name for d in await doctor_view.list_doctors(current_db_user=admin, db=db)] == ["Dr. Test"]

    other = Facility(id=uuid.uuid4(), code=f"O{uuid.uuid4().hex[:5]}", name="Other", state_code="BR")
    db.add(other)
    await db.flush()
    with pytest.raises(HTTPException) as refused:
        await doctor_view.my_patients(current_db_user=_Caller(other.id, uuid.uuid4(), ["admin"]), db=db,
                                      date_from=None, date_to=None, doctor_user_id=doctor.id)
    assert refused.value.status_code == 404


async def test_a_long_range_is_refused(db, seed):
    dept, _room, doctor = seed
    with pytest.raises(HTTPException) as refused:
        await doctor_view.my_patients(current_db_user=_Caller(dept.facility_id, doctor.id, ["doctor"]), db=db,
                                      date_from=date(2026, 1, 1), date_to=date(2026, 6, 1), doctor_user_id=None)
    assert refused.value.status_code == 422


async def test_reversed_date_range_returns_human_message(db, seed):
    dept, _room, doctor = seed
    with pytest.raises(HTTPException) as refused:
        await doctor_view.my_patients(
            current_db_user=_Caller(dept.facility_id, doctor.id, ["doctor"]),
            db=db,
            date_from=date(2026, 5, 10),
            date_to=date(2026, 5, 1),
            doctor_user_id=None,
        )
    assert refused.value.status_code == 422
    assert refused.value.detail["code"] == "bad_range"
    assert "Start date" in refused.value.detail["message"]


# ---------------------------------------------------------------- admin roster


async def test_an_admin_assigns_any_department_and_reads_the_whole_day(db, seed):
    dept, _room, doctor = seed
    doctor.department_id = dept.id
    doctor.is_active = True
    await db.flush()
    day = date(2026, 12, 1)
    entry = await queue_service.create_roster_entry(
        db, staff_user_id=doctor.id, department_id=dept.id, room_id=None, shift="morning", roster_date=day,
        caller_facility_id=dept.facility_id, caller_roles=["admin"], caller_department_id=None,
    )
    assert isinstance(entry, Roster)
    rows = await queue_service.list_facility_roster(db, roster_date=day, facility_id=dept.facility_id, department_id=None)
    assert [(r["staff_name"], r["department_name"], r["shift"], r["is_available"]) for r in rows] == [
        ("Dr. Test", "Test Dept", "morning", True)
    ]
    other = Facility(id=uuid.uuid4(), code=f"O{uuid.uuid4().hex[:5]}", name="Other", state_code="BR")
    db.add(other)
    await db.flush()
    assert await queue_service.list_facility_roster(db, roster_date=day, facility_id=other.id, department_id=None) == []


def test_roster_writes_admit_admin_now_that_admin_has_a_roster_screen():
    from tests.test_role_boundaries import _roles_for

    gates = {path: roles for path, roles in _roles_for("/queue/rosters") + _roles_for("/queue/roster-candidates")}
    assert gates["/queue/rosters/{roster_id}/availability"] == {"hod", "admin"}
    assert gates["/queue/rosters/facility"] == {"hod", "admin"}
    assert gates["/queue/roster-candidates"] == {"hod", "admin"}
