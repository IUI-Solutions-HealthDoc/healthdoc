"""GET /queue/queues — the endpoint that lets a queue be chosen.

POST /queue/tokens takes a queue_id and nothing returned one. /worklist is a
doctor's own list and doctor/admin-only, and creating a queue is not the same as
finding today's. So a token could only be issued by someone who already knew a
UUID, which meant it could not be issued from a screen at all.

What is pinned here is what makes the list usable rather than merely present:
facility scoping, the service_date window, the waiting count, and closed queues
staying out by default.
"""
from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from fastapi import HTTPException

from app.common.enums import QueuePriority
from app.departments.models import Department
from app.opd.models import Visit
from app.patients.models import Patient
from app.queue import service
from app.queue.models import Queue, QueueToken, Roster
from app.users.models import Facility, User
from tests.business_day import business_today

pytestmark = pytest.mark.asyncio

TODAY = business_today()


async def _token(db, queue, opd_visit, visit_id=None):
    # A real visit, not a fabricated uuid: create_token now loads it to check
    # the visit type and whose facility it belongs to.
    return await service.create_token(
        db,
        queue_id=queue.id,
        visit_id=visit_id or (await opd_visit()).id,
        priority=QueuePriority.NORMAL.value,
        caller_facility_id=queue.facility_id,
    )


async def test_list_returns_todays_queue_with_who_and_where(db, seed, queue):
    """A queue id alone is not a choice anyone can make."""
    dept, room, doctor = seed

    rows = await service.list_queues(db, dept.facility_id, TODAY)

    assert len(rows) == 1
    row = rows[0]
    assert row["id"] == queue.id
    assert row["doctor_name"] == doctor.full_name, "the receptionist picks a doctor, not a UUID"
    assert row["room_number"] == room.room_number
    assert row["waiting_count"] == 0
    assert row["now_serving"] is None


async def test_waiting_count_is_the_number_a_walk_in_is_routed_by(db, seed, queue, opd_visit):
    """Included on the row deliberately: computing it client-side would mean a
    request per doctor on the first screen of every morning."""
    await _token(db, queue, opd_visit)
    await _token(db, queue, opd_visit)

    (row,) = await service.list_queues(db, queue.facility_id, TODAY)
    assert row["waiting_count"] == 2


async def test_reception_queue_identifies_the_patient_attached_to_each_token(db, seed, queue, opd_visit):
    """A token number alone is not enough at a busy counter; reception must
    confirm the chart before changing its priority or answering a query."""
    dept, _room, doctor = seed
    patient = Patient(
        id=uuid.uuid4(),
        uhid="IN-TS-TST01-2026-000001-0",
        full_name="Asha Menon",
        sex="female",
        age_years=36,
        identity_path="demographics_only",
        facility_id=dept.facility_id,
        created_by=doctor.id,
    )
    visit = Visit(
        id=uuid.uuid4(),
        visit_number=f"V-{uuid.uuid4().hex[:8]}",
        patient_id=patient.id,
        facility_id=dept.facility_id,
        visit_type="opd",
        visit_date=datetime.now(UTC),
        created_by=doctor.id,
    )
    db.add_all([patient, visit])
    await db.flush()
    await _token(db, queue, opd_visit, visit.id)

    result = await service.list_queue_tokens(db, queue.id, dept.facility_id)

    assert result["items"][0]["patient_name"] == "Asha Menon"
    assert result["items"][0]["patient_identifier"] == patient.uhid


async def test_another_facilitys_queues_are_not_listed(db, seed, queue, roster_on_duty):
    """Facility scoping, same rule as every other list in this codebase."""
    other_facility = Facility(
        id=uuid.uuid4(), code=f"OT{uuid.uuid4().hex[:3].upper()}",
        name="Other Facility", state_code="TS",
    )
    db.add(other_facility)
    await db.flush()

    other_dept = Department(
        id=uuid.uuid4(), code="OTD", name="Other Dept", facility_id=other_facility.id,
    )
    other_doctor = User(
        id=uuid.uuid4(), keycloak_sub=f"other-{uuid.uuid4()}",
        username=f"otherdoc{uuid.uuid4().hex[:6]}", full_name="Dr. Other",
        facility_id=other_facility.id,
    )
    db.add_all([other_dept, other_doctor])
    await db.flush()
    await roster_on_duty(other_dept.id, other_doctor.id)

    await service.create_queue(
        db, department_id=other_dept.id, doctor_user_id=other_doctor.id,
        room_id=None, display_label="Other", service_date=TODAY,
        caller_facility_id=other_facility.id,
    )

    ours = await service.list_queues(db, queue.facility_id, TODAY)
    theirs = await service.list_queues(db, other_facility.id, TODAY)

    assert [r["id"] for r in ours] == [queue.id]
    assert queue.id not in [r["id"] for r in theirs]


async def test_yesterdays_queues_are_not_offered(db, seed, queue):
    """Queues are unique per (department, doctor, service_date), so without the
    date filter a reception screen would offer yesterday's rows beside today's
    and a walk-in could be booked into a clinic that has already ended."""
    rows = await service.list_queues(db, queue.facility_id, TODAY - timedelta(days=1))
    assert rows == []


async def test_closed_queues_are_hidden_by_default_but_reachable(db, seed, queue):
    """A paused or closed clinic is not somewhere to send a patient. It is still
    worth being able to see one, so open_only is a parameter rather than a
    hardcoded filter."""
    await service.pause_queue(
        db, queue.id, queue.facility_id,
        caller_roles=["admin"], caller_department_id=queue.department_id,
    )

    assert await service.list_queues(db, queue.facility_id, TODAY) == []

    all_rows = await service.list_queues(db, queue.facility_id, TODAY, open_only=False)
    assert [r["id"] for r in all_rows] == [queue.id]
    assert all_rows[0]["is_open"] is False


async def test_opening_options_are_named_facility_scoped_available_roster_rows(db, seed):
    dept, room, doctor = seed
    roster = Roster(
        id=uuid.uuid4(),
        staff_user_id=doctor.id,
        department_id=dept.id,
        room_id=room.id,
        shift="morning",
        roster_date=TODAY,
        is_available=True,
    )
    db.add(roster)
    await db.flush()

    options = await service.list_queue_opening_options(db, dept.facility_id, TODAY)

    assert options == [{
        "roster_id": roster.id,
        "staff_user_id": doctor.id,
        "staff_name": doctor.full_name,
        "department_id": dept.id,
        "department_name": dept.name,
        "department_name_hi": None,
        "room_id": room.id,
        "room_number": room.room_number,
        "shift": "morning",
    }]

    await service.create_queue(
        db, dept.id, doctor.id, room.id, None, TODAY, dept.facility_id
    )
    assert await service.list_queue_opening_options(db, dept.facility_id, TODAY) == []


async def test_bookable_providers_follow_the_booking_date_not_open_queues(db, seed):
    """Appointments are booked ahead. The picker must list the doctor rostered
    on the booking date even when their queue is already open, and nobody
    rostered on another date, unavailable, or at another facility."""
    dept, room, doctor = seed
    future = TODAY + timedelta(days=3)
    unavailable = User(
        id=uuid.uuid4(), keycloak_sub=f"off-{uuid.uuid4()}",
        username=f"offdoc{uuid.uuid4().hex[:6]}", full_name="Dr. Off",
        facility_id=dept.facility_id,
    )
    other_facility = Facility(
        id=uuid.uuid4(), code=f"BP{uuid.uuid4().hex[:3].upper()}",
        name="Elsewhere", state_code="TS",
    )
    db.add_all([unavailable, other_facility])
    await db.flush()
    other_dept = Department(
        id=uuid.uuid4(), code="BPD", name="Elsewhere Dept", facility_id=other_facility.id,
    )
    db.add(other_dept)
    await db.flush()
    db.add_all([
        Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=dept.id,
               room_id=room.id, shift="morning", roster_date=future, is_available=True),
        Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=dept.id,
               room_id=room.id, shift="evening", roster_date=future, is_available=True),
        Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=dept.id,
               room_id=room.id, shift="morning", roster_date=TODAY, is_available=True),
        Roster(id=uuid.uuid4(), staff_user_id=unavailable.id, department_id=dept.id,
               room_id=None, shift="morning", roster_date=future, is_available=False),
        Roster(id=uuid.uuid4(), staff_user_id=doctor.id, department_id=other_dept.id,
               room_id=None, shift="night", roster_date=future, is_available=True),
    ])
    await db.flush()
    await service.create_queue(db, dept.id, doctor.id, room.id, None, TODAY, dept.facility_id)

    expected = [{
        "staff_user_id": doctor.id, "staff_name": doctor.full_name, "department_id": dept.id,
    }]
    assert await service.list_bookable_providers(db, dept.facility_id, future) == expected
    assert await service.list_bookable_providers(db, dept.facility_id, TODAY) == expected
    assert await service.list_bookable_providers(
        db, dept.facility_id, future, department_id=other_dept.id
    ) == []
    assert await service.list_bookable_providers(
        db, dept.facility_id, TODAY + timedelta(days=1)
    ) == []


async def test_shortest_queue_first(db, seed, queue, opd_visit, roster_on_duty):
    """The order a receptionist reads it in."""
    dept, _room, _doctor = seed

    busy_doctor = User(
        id=uuid.uuid4(), keycloak_sub=f"busy-{uuid.uuid4()}",
        username=f"busydoc{uuid.uuid4().hex[:6]}", full_name="Dr. Busy",
        facility_id=dept.facility_id,
    )
    db.add(busy_doctor)
    await db.flush()
    await roster_on_duty(dept.id, busy_doctor.id)

    busy_queue = await service.create_queue(
        db, department_id=dept.id, doctor_user_id=busy_doctor.id,
        room_id=None, display_label="Busy", service_date=TODAY,
        caller_facility_id=dept.facility_id,
    )
    await _token(db, busy_queue, opd_visit)

    rows = await service.list_queues(db, dept.facility_id, TODAY)
    assert [r["waiting_count"] for r in rows] == [0, 1]


async def test_the_doctor_worklist_is_todays_only(db, seed, queue, opd_visit):
    """"Today's worklist" was every token the doctor had ever been issued.

    Queues are opened per service_date, so yesterday's unfinished tokens kept
    appearing — and the Waiting / In Service counters are computed in the
    browser over exactly these rows, so they counted patients who had gone
    home days before.
    """
    _dept, _room, doctor = seed
    today_token = await _token(db, queue, opd_visit)

    # Yesterday's queue and token are history, inserted as rows: neither can be
    # created through the service any more, which only opens today's queues.
    yesterday_queue = Queue(
        id=uuid.uuid4(),
        facility_id=queue.facility_id,
        department_id=queue.department_id,
        doctor_user_id=doctor.id,
        room_id=queue.room_id,
        display_label="Yesterday",
        service_date=business_today() - timedelta(days=1),
    )
    stale_visit = await opd_visit()
    stale_token = QueueToken(
        id=uuid.uuid4(),
        facility_id=queue.facility_id,
        queue_id=yesterday_queue.id,
        visit_id=stale_visit.id,
        sequence=1,
        token_display="TST-900",
        initial_priority=QueuePriority.NORMAL.value,
        status="waiting",
        priority=QueuePriority.NORMAL.value,
        priority_rank=6,
    )
    db.add(yesterday_queue)
    await db.flush()
    db.add(stale_token)
    await db.flush()

    rows = await service.get_doctor_worklist(db, doctor.id, queue.facility_id, ["doctor"])
    listed = {row["id"] for row in rows}

    assert today_token.id in listed
    assert stale_token.id not in listed, (
        "a token from a queue opened on an earlier day is not part of today's worklist"
    )

    # The single-token lookup stays unfiltered on purpose: a consultation open
    # across the business-day boundary must not stop loading halfway through.
    still_openable = await service.get_doctor_worklist(
        db, doctor.id, queue.facility_id, ["doctor"], token_id=stale_token.id
    )
    assert [row["id"] for row in still_openable] == [stale_token.id]


# ---------------- doctors only (QA 15 Dec 2026) ----------------

def _only(*subs):
    async def directory():
        return frozenset(subs)
    return directory


async def _staff(db, facility_id, department_id, name):
    user = User(
        id=uuid.uuid4(), keycloak_sub=f"sub-{uuid.uuid4()}", username=f"u{uuid.uuid4().hex[:8]}",
        full_name=name, facility_id=facility_id, department_id=department_id,
    )
    db.add(user)
    await db.flush()
    return user


async def test_nurses_are_not_openable_queues_or_bookable_doctors(db, seed, monkeypatch):
    dept, room, doctor = seed
    nurse = await _staff(db, dept.facility_id, dept.id, "Sunita Devi")
    for person in (doctor, nurse):
        db.add(Roster(id=uuid.uuid4(), staff_user_id=person.id, department_id=dept.id,
                      room_id=None, shift="morning", roster_date=TODAY, is_available=True))
    await db.flush()
    monkeypatch.setattr("app.users.directory.doctor_subs", _only(doctor.keycloak_sub))

    options = await service.list_queue_opening_options(db, dept.facility_id, TODAY)
    assert [o["staff_user_id"] for o in options] == [doctor.id]
    providers = await service.list_bookable_providers(db, dept.facility_id, TODAY, dept.id)
    assert [p["staff_user_id"] for p in providers] == [doctor.id]

    with pytest.raises(service.HTTPException) as refused:
        await service.create_queue(db, dept.id, nurse.id, None, None, TODAY, dept.facility_id)
    assert refused.value.status_code == 422
    assert refused.value.detail["code"] == "not_a_doctor"


async def test_two_doctors_cannot_share_a_room_in_one_shift(db, seed, monkeypatch):
    dept, room, doctor = seed
    doctor.department_id = dept.id
    second = await _staff(db, dept.facility_id, dept.id, "Dr. Priya Agarwal")
    nurse = await _staff(db, dept.facility_id, dept.id, "Pooja Singh")
    monkeypatch.setattr("app.users.directory.doctor_subs", _only(doctor.keycloak_sub, second.keycloak_sub))
    scope = dict(caller_facility_id=dept.facility_id, caller_roles=["admin"], caller_department_id=None)

    await service.create_roster_entry(db, staff_user_id=doctor.id, department_id=dept.id, room_id=room.id,
                                      shift="night", roster_date=TODAY, **scope)
    with pytest.raises(service.HTTPException) as clash:
        await service.create_roster_entry(db, staff_user_id=second.id, department_id=dept.id, room_id=room.id,
                                          shift="night", roster_date=TODAY, **scope)
    assert clash.value.status_code == 409
    assert clash.value.detail["code"] == "room_already_assigned"
    # A different shift, or a nurse in the same room, is fine.
    await service.create_roster_entry(db, staff_user_id=second.id, department_id=dept.id, room_id=room.id,
                                      shift="morning", roster_date=TODAY, **scope)
    await service.create_roster_entry(db, staff_user_id=nurse.id, department_id=dept.id, room_id=room.id,
                                      shift="night", roster_date=TODAY, **scope)


async def test_a_doctor_cannot_return_to_a_room_given_to_another(db, seed, monkeypatch):
    """Mark the first unavailable, give the room to a second, mark the first
    available again: both were then in one room (HOD sheet, bug 3)."""
    dept, room, doctor = seed
    doctor.department_id = dept.id
    second = await _staff(db, dept.facility_id, dept.id, "Dr. Priya Agarwal")
    monkeypatch.setattr("app.users.directory.doctor_subs", _only(doctor.keycloak_sub, second.keycloak_sub))
    scope = dict(caller_facility_id=dept.facility_id, caller_roles=["admin"], caller_department_id=None)
    first = await service.create_roster_entry(db, staff_user_id=doctor.id, department_id=dept.id, room_id=room.id,
                                              shift="evening", roster_date=TODAY, **scope)
    await service.update_roster_availability(db, first.id, False, **scope)
    replacement = await service.create_roster_entry(
        db, staff_user_id=second.id, department_id=dept.id, room_id=room.id,
        shift="evening", roster_date=TODAY, **scope)

    with pytest.raises(service.HTTPException) as clash:
        await service.update_roster_availability(db, first.id, True, **scope)
    assert clash.value.detail["code"] == "room_already_assigned"
    await db.refresh(first)
    assert first.is_available is False

    # Once the second doctor is out, the first can come back.
    await service.update_roster_availability(db, replacement.id, False, **scope)
    back, _event = await service.update_roster_availability(db, first.id, True, **scope)
    assert back.is_available is True


async def test_room_can_be_added_to_an_existing_roster_row(db, seed, monkeypatch):
    dept, room, doctor = seed
    doctor.department_id = dept.id
    other = await _staff(db, dept.facility_id, dept.id, "Dr. Second")
    monkeypatch.setattr("app.users.directory.doctor_subs", _only(doctor.keycloak_sub, other.keycloak_sub))
    scope = dict(caller_facility_id=dept.facility_id, caller_roles=["admin"], caller_department_id=None)
    entry = await service.create_roster_entry(db, staff_user_id=doctor.id, department_id=dept.id, room_id=None,
                                              shift="morning", roster_date=TODAY, **scope)
    queue = await service.create_queue(db, dept.id, doctor.id, None, None, TODAY, dept.facility_id)

    updated = await service.update_roster_room(db, entry.id, room.id, **scope)
    assert updated.room_id == room.id
    await db.refresh(queue)
    assert queue.room_id == room.id, "an open clinic without a room picks it up"

    other_entry = await service.create_roster_entry(db, staff_user_id=other.id, department_id=dept.id,
                                                    room_id=None, shift="morning", roster_date=TODAY, **scope)
    with pytest.raises(service.HTTPException) as clash:
        await service.update_roster_room(db, other_entry.id, room.id, **scope)
    assert clash.value.status_code == 409

    # An HOD of another department cannot touch the row; clearing works.
    with pytest.raises(service.HTTPException) as foreign:
        await service.update_roster_room(db, entry.id, None, caller_facility_id=dept.facility_id,
                                         caller_roles=["hod"], caller_department_id=uuid.uuid4())
    assert foreign.value.status_code == 403
    cleared = await service.update_roster_room(db, entry.id, None, **scope)
    assert cleared.room_id is None


@pytest.mark.parametrize(
    ("sex", "age_years", "priority", "refused"),
    [
        ("male", 46, "pregnant", True),
        ("female", 30, "pregnant", False),
        ("male", 46, "senior_citizen", True),
        ("male", 60, "senior_citizen", False),
        ("male", 46, "follow_up_recall", False),
    ],
)
async def test_a_priority_must_fit_the_patient(db, sex, age_years, priority, refused):
    # A man of 46 was given "Pregnant patient" priority at the desk (30 Dec 2026).
    patient = Patient(
        id=uuid.uuid4(), facility_id=uuid.uuid4(), full_name="Priority Case", uhid=f"IN-TS-{uuid.uuid4().hex[:8]}", sex=sex, age_years=age_years,
        identity_path="demographics_only", created_by=uuid.uuid4(),
    )
    visit = Visit(
        id=uuid.uuid4(), facility_id=patient.facility_id, patient_id=patient.id, visit_type="opd",
        visit_number=f"V-{uuid.uuid4().hex[:8]}", visit_date=datetime.now(UTC), created_by=uuid.uuid4(),
    )
    db.add_all([patient, visit])
    await db.flush()
    check = service._refuse_unfitting_priority(db, visit_id=visit.id, priority=priority, today=date(2026, 12, 30))
    if not refused:
        await check
        return
    with pytest.raises(HTTPException) as answer:
        await check
    assert answer.value.status_code == 422
    assert answer.value.detail["code"] == "priority_not_for_patient"
