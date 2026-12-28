"""Control-room patient records: opened for a reason, complete, and counted once.

From the QA report of 26 Dec 2026: names opened with one click and no reason;
the list stopped at 300 visits and the cards counted only those; the same
medicine entered twice was listed and counted twice; older visits had no
department.
"""

import importlib
import itertools
import uuid
from datetime import UTC, datetime, timedelta

import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from pydantic import ValidationError

from app.audit.models import AuditLog
from app.departments.models import Department
from app.monitor import record_access, records, service
from app.monitor import router as monitor_router
from app.opd.models import Encounter, Visit
from app.orders.models import Order, Prescription, PrescriptionItem
from app.patients.models import Patient
from app.pharmacy.models import PharmacyDispense, PharmacyDispenseItem
from app.queue.models import Queue, QueueToken, Roster
from app.users.models import User
from tests.monitor.test_analytics_and_public_stock import (
    NOW,
    TODAY,
    _at,
    _facility,
    _grant,
    _officer,
    _ward,
)

pytestmark = pytest.mark.asyncio

REASON = "Complaint about waiting time received from the district office"


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch):
    monkeypatch.setattr(service, "utcnow", lambda: NOW)


async def _visit(db, facility, clerk, *, at=None, vtype="opd", department=None, number=0) -> Visit:
    patient = Patient(id=uuid.uuid4(), uhid=f"U{uuid.uuid4().hex[:10]}", full_name=f"Patient {number}", sex="male",
                      age_years=30, identity_path="demographics_only", facility_id=facility.id, created_by=clerk.id)
    db.add(patient)
    await db.flush()
    visit = Visit(id=uuid.uuid4(), visit_number=f"V{uuid.uuid4().hex[:10]}", patient_id=patient.id,
                  facility_id=facility.id, visit_type=vtype, visit_date=at or _at(TODAY), created_by=clerk.id,
                  department_id=department.id if department else None)
    db.add(visit)
    await db.flush()
    return visit


async def _encounter(db, visit, doctor, *, started=None) -> Encounter:
    started = started or visit.visit_date + timedelta(minutes=10)
    encounter = Encounter(id=uuid.uuid4(), visit_id=visit.id, facility_id=visit.facility_id,
                          provider_user_id=doctor.id, started_at=started, created_by=doctor.id)
    db.add(encounter)
    await db.flush()
    return encounter


async def _department(db, facility, name) -> Department:
    dept = Department(id=uuid.uuid4(), name=name, code=f"D{uuid.uuid4().hex[:5]}", facility_id=facility.id)
    db.add(dept)
    await db.flush()
    return dept


async def _open(db, sub, facility, reason=REASON):
    return await monitor_router.open_patient_records(
        payload=monitor_router.RecordAccessIn(facility_id=facility.id, reason=reason), _key="k",
        user=_officer(sub), db=db,
    )


async def _records(db, sub, facility, **kw):
    kw.setdefault("page", 1)
    kw.setdefault("page_size", 50)
    return await monitor_router.get_patient_records(user=_officer(sub), db=db, facility_id=facility.id, **kw)


async def _refusal(call) -> HTTPException:
    with pytest.raises(HTTPException) as refused:
        await call
    return refused.value


# ---------------------------------------------------------------- a reason first


async def test_records_stay_closed_until_a_reason_is_given_and_close_again_after_an_hour(db, monkeypatch):
    facility, clerk = await _facility(db)
    await _visit(db, facility, clerk)
    sub = uuid.uuid4().hex
    await _grant(db, sub)

    refused = await _refusal(_records(db, sub, facility))
    assert (refused.status_code, refused.detail["code"]) == (403, "record_access_reason_required")

    opened = await _open(db, sub, facility)
    assert opened.expires_at - opened.granted_at == timedelta(hours=1)
    out = await _records(db, sub, facility)
    assert len(out.records) == 1 and out.access_expires_at == opened.expires_at

    monkeypatch.setattr(service, "utcnow", lambda: NOW + timedelta(hours=1, seconds=1))
    refused = await _refusal(_records(db, sub, facility))
    assert refused.detail["code"] == "record_access_reason_required"


async def test_a_reason_opens_one_hospital_for_one_officer(db):
    facility, _clerk = await _facility(db)
    second, _ = await _facility(db)
    sub, colleague = uuid.uuid4().hex, uuid.uuid4().hex
    await _grant(db, sub)
    await _grant(db, colleague)
    await _open(db, sub, facility)

    assert (await _refusal(_records(db, sub, second))).status_code == 403
    assert (await _refusal(_records(db, colleague, facility))).status_code == 403


async def test_the_hospital_can_read_who_opened_its_records_and_why(db):
    facility, _clerk = await _facility(db)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    await _open(db, sub, facility)
    entry = (await db.execute(
        sa.select(AuditLog).where(AuditLog.facility_id == facility.id, AuditLog.action == "break_glass_access")
    )).scalar_one()
    assert (entry.resource_type, entry.reason, entry.role) == ("monitor_patient_records", REASON, "monitor")
    assert entry.new_value["monitor_username"] == "officer"


async def test_asking_again_while_open_neither_extends_the_hour_nor_adds_an_entry(db, monkeypatch):
    facility, _clerk = await _facility(db)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    first = await _open(db, sub, facility)
    monkeypatch.setattr(service, "utcnow", lambda: NOW + timedelta(minutes=30))
    again = await _open(db, sub, facility)
    assert again.expires_at == first.expires_at
    entries = (await db.execute(
        sa.select(sa.func.count()).select_from(AuditLog)
        .where(AuditLog.facility_id == facility.id, AuditLog.action == "break_glass_access")
    )).scalar_one()
    assert entries == 1


async def test_a_hospital_outside_the_grant_is_404_and_a_thin_reason_is_refused(db):
    facility, _clerk = await _facility(db, district="Agra")
    sub = uuid.uuid4().hex
    await _grant(db, sub, "Mathura")
    assert (await _refusal(_open(db, sub, facility))).status_code == 404
    with pytest.raises(ValidationError):
        monitor_router.RecordAccessIn(facility_id=facility.id, reason="  checking           ")


# ---------------------------------------------------------------- the whole range


async def test_pages_cover_every_visit_and_the_totals_do_not_depend_on_the_page(db):
    facility, clerk = await _facility(db)
    doctor = User(id=uuid.uuid4(), keycloak_sub=uuid.uuid4().hex, username=f"d{uuid.uuid4().hex[:8]}",
                  full_name="Dr. A", facility_id=facility.id)
    db.add(doctor)
    await db.flush()
    # Same arrival time for all: the order still has to be stable between pages.
    visits = [await _visit(db, facility, clerk, number=n) for n in range(7)]
    for visit in visits[:3]:
        await _encounter(db, visit, doctor)
    await _visit(db, facility, clerk, vtype="ipd")

    seen: list[uuid.UUID] = []
    for page in (1, 2, 3):
        out = await records.patient_records(
            db, facility.id, day_from=TODAY, day_to=TODAY, page=page, page_size=3)
        seen += [r["visit_id"] for r in out["records"]]
        assert out["total"] == 8
        assert {k: out["summary"][k] for k in ("visits", "patients", "opd", "ipd", "seen", "median_wait_minutes")} == {
            "visits": 8, "patients": 8, "opd": 7, "ipd": 1, "seen": 3, "median_wait_minutes": 10.0}
    assert len(seen) == 8 and len(set(seen)) == 8


async def test_a_medicine_entered_twice_is_one_line_and_one_medicine(db):
    facility, clerk = await _facility(db)
    visit = await _visit(db, facility, clerk)
    encounter = await _encounter(db, visit, clerk)
    rx = Prescription(id=uuid.uuid4(), encounter_id=encounter.id, facility_id=facility.id,
                      patient_id=visit.patient_id, created_by=clerk.id)
    db.add(rx)
    await db.flush()

    # One transaction gives every row the same created_at, and the list would then
    # follow the random ids. Entered a second apart, it follows the doctor.
    entered = itertools.count()

    async def item(name, **kw):
        fields = {"dosage": "800 mg", "frequency": "1-1-1", "duration_days": 5, "route": "oral", **kw}
        row = PrescriptionItem(id=uuid.uuid4(), prescription_id=rx.id, medicine_name=name,
                               created_at=NOW + timedelta(seconds=next(entered)), **fields)
        db.add(row)
        await db.flush()
        return row

    await item("TAB ACICLOVIR 800MG")
    given = await item("Tab  Aciclovir 800mg")  # the same medicine to a reader
    await item("TAB ACICLOVIR 800MG")
    await item("TAB ACICLOVIR 800MG", duration_days=7)  # a different course stays apart
    dispense = PharmacyDispense(id=uuid.uuid4(), prescription_id=rx.id, visit_id=visit.id,
                                status="dispensed", is_current=True, dispensed_by=clerk.id)
    db.add(dispense)
    await db.flush()
    db.add(PharmacyDispenseItem(id=uuid.uuid4(), dispense_id=dispense.id, prescription_item_id=given.id,
                                quantity_dispensed=15, quantity_prescribed=15))
    await db.flush()

    out = await records.patient_records(db, facility.id, day_from=TODAY, day_to=TODAY)
    [row] = out["records"]
    assert [(" ".join(m["medicine"].upper().split()), m["duration_days"], m["dispense_status"], m["quantity_dispensed"])
            for m in row["medicines"]] == [
        ("TAB ACICLOVIR 800MG", 5, "dispensed", "15"), ("TAB ACICLOVIR 800MG", 7, "not_dispensed", None)]
    assert (out["summary"]["medicines"], out["summary"]["medicines_dispensed"]) == (2, 1)
    stored = (await db.execute(sa.select(sa.func.count()).select_from(PrescriptionItem)
                               .where(PrescriptionItem.prescription_id == rx.id))).scalar_one()
    assert stored == 4, "the prescription itself keeps every row"


# ---------------------------------------------------------------- department of older visits


async def test_older_visits_take_the_department_that_was_recorded_and_never_a_guess(db):
    facility, clerk = await _facility(db)
    medicine = await _department(db, facility, "General Medicine")
    surgery = await _department(db, facility, "General Surgery")
    doctor = User(id=uuid.uuid4(), keycloak_sub=uuid.uuid4().hex, username=f"d{uuid.uuid4().hex[:8]}",
                  full_name="Dr. A", facility_id=facility.id, department_id=surgery.id)
    db.add(doctor)
    await db.flush()

    queued = await _visit(db, facility, clerk)
    queue = Queue(id=uuid.uuid4(), facility_id=facility.id, department_id=medicine.id, doctor_user_id=doctor.id,
                  service_date=TODAY)
    db.add(queue)
    await db.flush()
    db.add(QueueToken(id=uuid.uuid4(), facility_id=facility.id, queue_id=queue.id, visit_id=queued.id, sequence=1,
                      token_display="M-001", initial_priority="normal"))
    await _encounter(db, queued, doctor)  # the doctor's own department must not win over the queue

    ward, beds = await _ward(db, facility)
    ward.department_id = medicine.id
    from app.admissions.models import Admission
    admitted = await _visit(db, facility, clerk, vtype="ipd")
    db.add(Admission(id=uuid.uuid4(), visit_id=admitted.id, patient_id=admitted.patient_id, ward_id=ward.id,
                     bed_id=beds[0].id, admitted_at=_at(TODAY), status="admitted", created_by=clerk.id))

    rostered = await _visit(db, facility, clerk, vtype="emergency")
    await _encounter(db, rostered, doctor)
    db.add(Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=medicine.id, shift="morning",
                  roster_date=TODAY, is_available=True))
    own = await _visit(db, facility, clerk, at=_at(TODAY - timedelta(days=1)), vtype="emergency")
    await _encounter(db, own, doctor)
    unknown = await _visit(db, facility, clerk)
    kept = await _visit(db, facility, clerk, department=surgery)
    await db.flush()

    migration = importlib.import_module("migrations.versions.0123_visit_departments_backfill")
    for statement in (migration.FROM_QUEUE, migration.FROM_WARD, migration.FROM_DOCTOR):
        await db.execute(sa.text(statement))
    found = dict((await db.execute(sa.select(Visit.id, Visit.department_id)
                                   .where(Visit.facility_id == facility.id))).all())
    assert found == {
        queued.id: medicine.id, admitted.id: medicine.id, rostered.id: medicine.id, own.id: surgery.id,
        unknown.id: None, kept.id: surgery.id,
    }


async def test_a_patient_seen_without_a_queue_gets_the_doctors_department(db):
    from app.encounters.schemas import EncounterCreate
    from app.encounters.service import create_encounter

    facility, clerk = await _facility(db)
    emergency = await _department(db, facility, "Emergency")
    clerk.department_id = emergency.id
    visit = await _visit(db, facility, clerk)
    await create_encounter(
        db, EncounterCreate(visit_id=visit.id, provider_user_id=clerk.id, started_at=datetime.now(UTC)),
        actor_id=clerk.id, facility_id=facility.id,
    )
    assert visit.department_id == emergency.id


# ---------------------------------------------------------------- attendance


async def test_a_doctor_who_only_wrote_orders_was_at_work(db):
    """An emergency doctor's day is often orders and an admission, no consultation."""
    facility, clerk = await _facility(db)
    dept = await _department(db, facility, "Emergency")
    doctor = User(id=uuid.uuid4(), keycloak_sub=uuid.uuid4().hex, username=f"d{uuid.uuid4().hex[:8]}",
                  full_name="Dr. Manoj Yadav", designation="Emergency Physician", facility_id=facility.id)
    db.add(doctor)
    await db.flush()
    for day in (TODAY - timedelta(days=1), TODAY):
        db.add(Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=dept.id, shift="night",
                      roster_date=day, is_available=True))
    visit = await _visit(db, facility, clerk, vtype="emergency")
    encounter = Encounter(id=uuid.uuid4(), visit_id=visit.id, facility_id=facility.id, provider_user_id=clerk.id,
                          created_by=clerk.id)
    db.add(encounter)
    await db.flush()
    db.add(Order(id=uuid.uuid4(), order_number=f"O{uuid.uuid4().hex[:8]}", encounter_id=encounter.id,
                 facility_id=facility.id, patient_id=visit.patient_id, order_type="lab", ordered_at=_at(TODAY),
                 created_by=doctor.id))
    await db.flush()
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    out = await monitor_router.get_operations(user=_officer(sub), db=db, days=30, district=None, facility_id=None)
    [row] = [d for d in out.doctors if d["name"] == "Dr. Manoj Yadav"]
    assert (row["rostered_days"], row["present_days"], row["absent_days"], row["present_today"]) == (2, 1, 1, True)
    assert row["patients_seen"] == 0 and row["patients_per_day"] is None
    # Whoever else wrote orders is not made a doctor by it.
    assert [d["name"] for d in out.doctors] == ["Dr. Manoj Yadav"]


async def test_the_reason_length_is_the_same_in_the_api_and_the_database():
    assert record_access.REASON_MIN == 20
