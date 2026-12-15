"""Control-room operations: doctors' attendance and patient timings.

Attendance is the roster against days with a consultation; waits come from
visit registration to the first consultation. Both must come out of the source
rows exactly, ignore implausible intervals rather than zero them, and stay
inside the officer's grant.
"""

import uuid
from datetime import date, timedelta

import pytest
from fastapi import HTTPException

from app.departments.models import Department
from app.monitor import router as monitor_router
from app.monitor import service
from app.opd.models import Encounter, Visit
from app.patients.models import Patient
from app.queue.models import Roster
from app.users.models import User
from tests.monitor.test_analytics_and_public_stock import (
    NOW,
    TODAY,
    _analytics,
    _at,
    _facility,
    _grant,
    _officer,
    _stock,
)

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch):
    monkeypatch.setattr(service, "utcnow", lambda: NOW)


async def _department(db, facility):
    dept = Department(id=uuid.uuid4(), name="General Medicine", code=f"G{uuid.uuid4().hex[:4]}",
                      facility_id=facility.id)
    db.add(dept)
    await db.flush()
    return dept


async def _doctor(db, facility, name="Dr. Rahul Sharma"):
    doctor = User(id=uuid.uuid4(), keycloak_sub=uuid.uuid4().hex, username=f"d{uuid.uuid4().hex[:8]}",
                  full_name=name, designation="Consultant Physician", facility_id=facility.id)
    db.add(doctor)
    await db.flush()
    return doctor


async def _roster(db, user, dept, day):
    db.add(Roster(id=uuid.uuid4(), staff_user_id=user.id, department_id=dept.id, shift="morning",
                  roster_date=day, is_available=True))
    await db.flush()


async def _opd(db, facility, clerk, doctor, *, day: date, hour: int, wait_minutes: int | None, consult=12):
    patient = Patient(id=uuid.uuid4(), uhid=f"U{uuid.uuid4().hex[:10]}", full_name="Patient", sex="male",
                      age_years=30, identity_path="demographics_only", facility_id=facility.id,
                      created_by=clerk.id)
    db.add(patient)
    await db.flush()
    arrived = _at(day, hour)
    visit = Visit(id=uuid.uuid4(), visit_number=f"V{uuid.uuid4().hex[:10]}", patient_id=patient.id,
                  facility_id=facility.id, visit_type="opd", status="completed", visit_date=arrived,
                  created_by=clerk.id)
    db.add(visit)
    await db.flush()
    if wait_minutes is not None:
        started = arrived + timedelta(minutes=wait_minutes)
        db.add(Encounter(id=uuid.uuid4(), visit_id=visit.id, facility_id=facility.id, provider_user_id=doctor.id,
                         started_at=started, ended_at=started + timedelta(minutes=consult), created_by=doctor.id))
        await db.flush()


async def _ops(db, sub, **kw):
    return await monitor_router.get_operations(user=_officer(sub), db=db, days=kw.get("days", 30),
                                               district=kw.get("district"), facility_id=kw.get("facility_id"))


async def test_attendance_is_roster_against_days_with_consultations(db):
    facility, clerk = await _facility(db)
    dept = await _department(db, facility)
    doctor = await _doctor(db, facility)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    # Rostered on the 27th, 28th and today; consulted on the 27th, today, and a day off (the 25th).
    for day in (date(2026, 11, 27), date(2026, 11, 28), TODAY):
        await _roster(db, doctor, dept, day)
    for day in (date(2026, 11, 27), date(2026, 11, 25)):
        await _opd(db, facility, clerk, doctor, day=day, hour=10, wait_minutes=20)
    await _opd(db, facility, clerk, doctor, day=TODAY, hour=9, wait_minutes=40)

    out = await _ops(db, sub)
    [row] = out.doctors
    assert row["name"] == "Dr. Rahul Sharma" and row["department"] == "General Medicine"
    assert (row["rostered_days"], row["present_days"], row["absent_days"], row["extra_days"]) == (3, 2, 1, 1)
    assert row["attendance_percent"] == 67
    assert row["patients_seen"] == 3 and row["on_duty_today"] and row["present_today"]
    assert out.today["doctors_on_duty"] == 1 and out.today["doctors_present"] == 1
    by_day = {d["day"]: d for d in out.attendance_daily}
    assert (by_day["2026-11-28"]["rostered"], by_day["2026-11-28"]["absent"]) == (1, 1)
    assert by_day["2026-11-25"]["extra"] == 1
    assert len(out.attendance_daily) == 30


async def test_today_lists_every_shift_a_doctor_is_rostered_for(db):
    facility, clerk = await _facility(db)
    dept = await _department(db, facility)
    doctor = await _doctor(db, facility)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    for shift in ("evening", "morning"):
        db.add(Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=dept.id, shift=shift,
                      roster_date=TODAY, is_available=True))
    await db.flush()
    out = await _ops(db, sub)
    [row] = out.doctors
    assert row["shift_today"] == "morning, evening"


async def test_waits_come_from_registration_to_first_consultation(db):
    facility, clerk = await _facility(db)
    doctor = await _doctor(db, facility)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    for minutes in (10, 20, 30, 50):
        await _opd(db, facility, clerk, doctor, day=date(2026, 11, 26), hour=10, wait_minutes=minutes, consult=8)
    # A consultation logged before the visit is a data error, not a zero wait.
    await _opd(db, facility, clerk, doctor, day=date(2026, 11, 26), hour=11, wait_minutes=-30)
    # Registered this morning and not yet seen.
    await _opd(db, facility, clerk, doctor, day=TODAY, hour=10, wait_minutes=None)

    timings = (await _ops(db, sub)).timings
    assert timings["opd_visits"] == 6 and timings["timed_visits"] == 4
    assert timings["median_wait_minutes"] == 25 and timings["median_consult_minutes"] == 8
    assert timings["still_waiting_today"] == 1
    buckets = {b["bucket"]: b["visits"] for b in timings["wait_distribution"]}
    assert (buckets["under 15 min"], buckets["15-30 min"], buckets["30-45 min"], buckets["45-60 min"]) == (1, 1, 1, 1)
    assert {h["hour"]: h["arrivals"] for h in timings["by_hour"]} == {10: 5, 11: 1}


async def test_operations_stay_inside_the_grant(db):
    await _facility(db, district="Mathura")
    other, other_clerk = await _facility(db, district="Agra")
    elsewhere = await _doctor(db, other, name="Dr. Elsewhere")
    await _opd(db, other, other_clerk, elsewhere, day=date(2026, 11, 26), hour=10, wait_minutes=15)
    sub = uuid.uuid4().hex
    await _grant(db, sub, district="Mathura")
    out = await _ops(db, sub)
    assert out.doctors == [] and out.timings["opd_visits"] == 0
    with pytest.raises(HTTPException) as refused:
        await _ops(db, sub, facility_id=other.id)
    assert refused.value.status_code == 404
    with pytest.raises(HTTPException) as no_grant:
        await _ops(db, uuid.uuid4().hex)
    assert no_grant.value.status_code == 403


async def test_pharmacy_lists_what_is_short_out_of_stock_first(db):
    facility, clerk = await _facility(db)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    await _stock(db, facility, clerk, name="Tab Plenty", qty=50, expiry=TODAY + timedelta(days=200))
    await _stock(db, facility, clerk, name="Tab Short", qty=3, expiry=TODAY + timedelta(days=200))
    await _stock(db, facility, clerk, name="Tab Gone", qty=0, expiry=TODAY + timedelta(days=200))
    short = (await _analytics(db, sub)).pharmacy["short_items"]
    assert [(r["name"], r["status"]) for r in short] == [("Tab Gone", "out"), ("Tab Short", "low")]
