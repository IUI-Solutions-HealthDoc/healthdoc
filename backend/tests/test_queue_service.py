"""tests/test_queue_service.py

Rewritten to match the current service.py: facility scoping on every
function, queue_counters for token_display, and the full priority
elevation rewrite (reason, tier-based roles, doctor/hod checks, MFA,
audit trail).

Run with: pytest tests/test_queue_service.py -v
"""
import uuid
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select

from app.departments.models import Department
from app.notifications.models import NotificationHistory
from app.queue import service
from app.queue.models import QueueTokenPriorityChange
from app.users.models import Facility, User
from tests.business_day import business_today

pytestmark = pytest.mark.asyncio


# --------------------------------------------------------------------------- #
# Extra fixtures, built on top of conftest.py's db/seed/queue
# --------------------------------------------------------------------------- #

@pytest_asyncio.fixture
async def hod_in_department(db, seed):
    """A user with the hod role's real-world shape: department_id set to
    the SAME department as the queue. Role itself ("hod") isn't stored
    on the user row -- it's passed directly as caller_roles in these
    tests, since we're calling service.py functions directly rather than
    going through a real JWT."""
    dept, _room, _doctor = seed
    user = User(
        id=uuid.uuid4(), keycloak_sub=f"hod-{uuid.uuid4()}", username=f"hod{uuid.uuid4().hex[:6]}",
        full_name="Dr. HOD", facility_id=dept.facility_id, department_id=dept.id,
    )
    db.add(user)
    await db.flush()
    return user


@pytest_asyncio.fixture
async def hod_in_other_department(db, seed):
    """Same idea, but department_id points at a DIFFERENT department --
    used to confirm hod is blocked from acting outside their own dept."""
    dept, _room, _doctor = seed
    other_dept = Department(id=uuid.uuid4(), code="OTH", name="Other Dept", facility_id=dept.facility_id)
    db.add(other_dept)
    await db.flush()
    user = User(
        id=uuid.uuid4(), keycloak_sub=f"hod-other-{uuid.uuid4()}", username=f"hodother{uuid.uuid4().hex[:6]}",
        full_name="Dr. Other HOD", facility_id=dept.facility_id, department_id=other_dept.id,
    )
    db.add(user)
    await db.flush()
    return user


@pytest_asyncio.fixture
async def other_doctor(db, seed):
    """A second doctor who does NOT own the test queue -- used to confirm
    doctor_recall is blocked for anyone but the queue's own doctor."""
    dept, _room, _doctor = seed
    user = User(
        id=uuid.uuid4(), keycloak_sub=f"otherdoc-{uuid.uuid4()}", username=f"otherdoc{uuid.uuid4().hex[:6]}",
        full_name="Dr. Other", facility_id=dept.facility_id,
    )
    db.add(user)
    await db.flush()
    return user


# --------------------------------------------------------------------------- #
# FACILITY SCOPING (Blocker 1)
# --------------------------------------------------------------------------- #

async def test_create_queue_derives_facility_from_department(db, seed, roster_on_duty):
    dept, room, doctor = seed
    from datetime import date
    await roster_on_duty(dept.id, doctor.id)
    queue = await service.create_queue(db, dept.id, doctor.id, room.id, "label", business_today(), dept.facility_id)
    assert queue.facility_id == dept.facility_id

async def test_create_queue_wrong_caller_facility_404(db, seed):
    """A caller at a different facility cannot create a queue for this
    department."""
    dept, room, doctor = seed
    from datetime import date
    other_facility_id = uuid.uuid4()
    with pytest.raises(HTTPException) as exc:
        await service.create_queue(db, dept.id, doctor.id, room.id, "label", business_today(), other_facility_id)
    assert exc.value.status_code == 404

async def test_create_token_wrong_facility_404(db, queue, seed, opd_visit):
    """A caller elsewhere cannot issue against this queue.

    The visit is created at the CALLER's facility on purpose. Handing this a
    visit from the queue's facility would stop at the visit check above and
    never reach the queue scoping this test is named for — it would pass while
    proving something else.
    """
    dept, _room, _doctor = seed
    other_facility = Facility(
        id=uuid.uuid4(), code=f"OTH{uuid.uuid4().hex[:5]}", name="Other", state_code="TS"
    )
    db.add(other_facility)
    await db.flush()
    visit = await opd_visit(facility_id=other_facility.id)

    with pytest.raises(HTTPException) as exc:
        await service.create_token(db, queue.id, visit.id, "normal", other_facility.id)
    assert exc.value.status_code == 404
    assert exc.value.detail == "Queue not found", (
        "must fail on queue scope, not on the visit lookup before it"
    )
    assert dept.facility_id != other_facility.id


async def test_create_token_rejects_another_facilitys_visit(db, queue, opd_visit):
    """Before this check the endpoint took any visit id at all.

    404, not 403: a 403 would confirm the visit exists.
    """
    other_facility = Facility(
        id=uuid.uuid4(), code=f"OTH{uuid.uuid4().hex[:5]}", name="Other", state_code="TS"
    )
    db.add(other_facility)
    await db.flush()
    stranger = await opd_visit(facility_id=other_facility.id)

    with pytest.raises(HTTPException) as exc:
        await service.create_token(db, queue.id, stranger.id, "normal", queue.facility_id)
    assert exc.value.status_code == 404
    assert exc.value.detail == "Visit not found"


@pytest.mark.parametrize("visit_type", ["ipd", "day_care", "emergency", "teleconsult"])
async def test_only_an_outpatient_visit_takes_a_counter_token(db, queue, opd_visit, visit_type):
    """The reported defect: reception issued an OPD token for every visit type.

    Enforced here rather than only in the screen, because a hidden control
    stops a confused user and does nothing about a token and curl.
    """
    visit = await opd_visit(visit_type=visit_type)
    with pytest.raises(HTTPException) as exc:
        await service.create_token(db, queue.id, visit.id, "normal", queue.facility_id)
    assert exc.value.status_code == 422
    assert visit_type in exc.value.detail

    # And the type that DOES take one still does — otherwise this rule could be
    # satisfied by refusing everybody.
    outpatient = await opd_visit(visit_type="opd")
    token = await service.create_token(db, queue.id, outpatient.id, "normal", queue.facility_id)
    assert token.status == "waiting"


async def test_initial_token_priority_uses_the_same_role_boundary_as_elevation():
    service.require_initial_priority_allowed("senior_citizen", ["receptionist"])
    service.require_initial_priority_allowed("emergency", ["emergency"])

    with pytest.raises(HTTPException) as exc:
        service.require_initial_priority_allowed("emergency", ["receptionist"])
    assert exc.value.status_code == 403

    with pytest.raises(HTTPException) as exc:
        service.require_initial_priority_allowed("invented", ["receptionist"])
    assert exc.value.status_code == 422


async def test_list_queue_tokens_wrong_facility_404(db, queue):
    other_facility_id = uuid.uuid4()
    with pytest.raises(HTTPException) as exc:
        await service.list_queue_tokens(db, queue.id, other_facility_id)
    assert exc.value.status_code == 404


# --------------------------------------------------------------------------- #
# QUEUE_COUNTERS (Blocker 3) -- the actual "two doctors, same number" fix
# --------------------------------------------------------------------------- #

async def test_token_display_sequence_within_one_queue(db, queue, opd_visit):
    t1 = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    t2 = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    assert t1.token_display.endswith("-001")
    assert t2.token_display.endswith("-002")


async def test_two_doctors_same_department_share_counter_no_collision(db, seed, opd_visit, roster_on_duty):
    """THE core Blocker 3 test. Two different doctors, same department,
    same day -- their tokens must NOT both be "-001"."""
    from datetime import date
    dept, room, doctor_a = seed

    doctor_b = User(
        id=uuid.uuid4(), keycloak_sub=f"docb-{uuid.uuid4()}", username=f"docb{uuid.uuid4().hex[:6]}",
        full_name="Dr. B", facility_id=dept.facility_id,
    )
    db.add(doctor_b)
    await db.flush()
    await roster_on_duty(dept.id, doctor_a.id)
    await roster_on_duty(dept.id, doctor_b.id)

    queue_a = await service.create_queue(db, dept.id, doctor_a.id, room.id, "Queue A", business_today(), dept.facility_id)
    queue_b = await service.create_queue(db, dept.id, doctor_b.id, room.id, "Queue B", business_today(), dept.facility_id)
 
    tok_a = await service.create_token(db, queue_a.id, (await opd_visit()).id, "normal", queue_a.facility_id)
    tok_b = await service.create_token(db, queue_b.id, (await opd_visit()).id, "normal", queue_b.facility_id)
    
    assert tok_a.token_display != tok_b.token_display
    assert tok_a.token_display.endswith("-001")
    assert tok_b.token_display.endswith("-002")  # shares dept.'s counter, not queue_a's


# --------------------------------------------------------------------------- #
# CALL NEXT / STUCK TOKEN (unchanged logic, re-verified against new code)
# --------------------------------------------------------------------------- #

async def test_call_next_respects_priority_over_age(db, queue, opd_visit):
    await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    emergency_tok = await service.create_token(db, queue.id, (await opd_visit()).id, "emergency", queue.facility_id)
    called, _pending_event = await service.call_next_token(db, queue.id, queue.facility_id)
    assert called.id == emergency_tok.id


async def test_call_next_wrong_facility_404(db, queue, opd_visit):
    await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    with pytest.raises(HTTPException) as exc:
        await service.call_next_token(db, queue.id, uuid.uuid4())
    assert exc.value.status_code == 404


async def test_call_next_returns_pending_event_with_no_pii(db, queue, opd_visit):
    await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    called, pending_event = await service.call_next_token(db, queue.id, queue.facility_id)
 
    assert pending_event is not None
    assert pending_event["event_type"] == "token_called"
    assert pending_event["channel"] == f"queue:{queue.department_id}"
    payload = pending_event["payload"]
    assert set(payload.keys()) == {
        "department_id", "queue_id", "doctor_name", "room_number", "token_display", "now_serving",
    }
    assert payload["token_display"] == called.token_display
 
    rows = (await db.execute(select(NotificationHistory))).scalars().all()
    assert len(rows) == 1


# --------------------------------------------------------------------------- #
# PRIORITY ELEVATION (Blocker 4) -- reason, tier authority, audit trail
# --------------------------------------------------------------------------- #

async def test_elevate_priority_requires_reason(db, queue, opd_visit):
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "emergency", "short", caller_sub="x", caller_roles=["doctor"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 422


async def test_elevate_priority_rejects_same_priority(db, queue, seed, opd_visit):
    _dept, _room, doctor = seed
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "normal", "no actual change requested here",
            caller_sub=doctor.keycloak_sub, caller_roles=["doctor"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 422


async def test_elevate_priority_receptionist_can_set_senior_citizen(db, queue, opd_visit):
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    # receptionist has no department_id requirement for this tier
    fake_receptionist_sub = f"recep-{uuid.uuid4()}"
    from app.users.models import User as UserModel
    recep = UserModel(
        id=uuid.uuid4(), keycloak_sub=fake_receptionist_sub, username=f"r{uuid.uuid4().hex[:6]}",
        full_name="Recep", facility_id=queue.facility_id,
    )
    db.add(recep)
    await db.flush()

    updated = await service.elevate_priority(
        db, tok.id, "senior_citizen", "confirmed senior citizen at registration desk",
        caller_sub=fake_receptionist_sub, caller_roles=["receptionist"],
        caller_amr=[], caller_facility_id=queue.facility_id,
    )
    assert updated.priority == "senior_citizen"


async def test_elevate_priority_receptionist_cannot_set_emergency(db, queue, seed, opd_visit):
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "emergency", "patient looks critically unwell",
            caller_sub="whoever", caller_roles=["receptionist"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 403


async def test_elevate_priority_doctor_recall_requires_own_doctor(db, queue, seed, other_doctor, opd_visit):
    _dept, _room, owning_doctor = seed
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)

    # The OTHER doctor (not this queue's own) tries to set doctor_recall.
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "doctor_recall", "results just came back, need them now",
            caller_sub=other_doctor.keycloak_sub, caller_roles=["doctor"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 403

    # The queue's own doctor succeeds with the exact same request.
    updated = await service.elevate_priority(
        db, tok.id, "doctor_recall", "results just came back, need them now",
        caller_sub=owning_doctor.keycloak_sub, caller_roles=["doctor"],
        caller_amr=[], caller_facility_id=queue.facility_id,
    )
    assert updated.priority == "doctor_recall"


async def test_elevate_priority_admin_override_requires_hod_and_mfa(
    db, queue, hod_in_department, opd_visit, monkeypatch,
):
    # The OTP check applies only with MFA switched on (settings.mfa_required).
    monkeypatch.setattr(service, "get_settings", lambda: SimpleNamespace(mfa_required=True))
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)

    # hod, right department, but NO MFA -- rejected.
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "admin_override", "VIP protocol per facility policy",
            caller_sub=hod_in_department.keycloak_sub, caller_roles=["hod"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 403

    # hod, right department, WITH MFA -- succeeds.
    updated = await service.elevate_priority(
        db, tok.id, "admin_override", "VIP protocol per facility policy",
        caller_sub=hod_in_department.keycloak_sub, caller_roles=["hod"],
        caller_amr=["otp"], caller_facility_id=queue.facility_id,
    )
    assert updated.priority == "admin_override"


async def test_elevate_priority_admin_override_wrong_department_blocked(db, queue, hod_in_other_department, opd_visit):
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "admin_override", "VIP protocol per facility policy",
            caller_sub=hod_in_other_department.keycloak_sub, caller_roles=["hod"],
            caller_amr=["otp"], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 403


async def test_elevate_priority_demote_requires_hod(db, queue, seed, hod_in_department, opd_visit):
    _dept, _room, doctor = seed
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "emergency", queue.facility_id)

    # A doctor tries to demote emergency -> normal. Blocked.
    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "normal", "this was flagged emergency by mistake",
            caller_sub=doctor.keycloak_sub, caller_roles=["doctor"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 403

    # hod, same department, demotes successfully.
    updated = await service.elevate_priority(
        db, tok.id, "normal", "this was flagged emergency by mistake",
        caller_sub=hod_in_department.keycloak_sub, caller_roles=["hod"],
        caller_amr=[], caller_facility_id=queue.facility_id,
    )
    assert updated.priority == "normal"


async def test_elevate_priority_only_waiting_tokens(db, queue, seed, opd_visit):
    _dept, _room, doctor = seed
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    await service.call_next_token(db, queue.id, queue.facility_id)  # now 'called', not 'waiting'

    with pytest.raises(HTTPException) as exc:
        await service.elevate_priority(
            db, tok.id, "emergency", "trying to elevate after being called",
            caller_sub=doctor.keycloak_sub, caller_roles=["doctor"],
            caller_amr=[], caller_facility_id=queue.facility_id,
        )
    assert exc.value.status_code == 409


async def test_elevate_priority_writes_audit_row(db, queue, seed, opd_visit):
    _dept, _room, doctor = seed
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)

    await service.elevate_priority(
        db, tok.id, "doctor_recall", "results just came back, need them now",
        caller_sub=doctor.keycloak_sub, caller_roles=["doctor"],
        caller_amr=[], caller_facility_id=queue.facility_id,
    )

    rows = (
        await db.execute(select(QueueTokenPriorityChange).where(QueueTokenPriorityChange.queue_token_id == tok.id))
    ).scalars().all()
    assert len(rows) == 1
    assert rows[0].from_priority == "normal"
    assert rows[0].to_priority == "doctor_recall"
    assert rows[0].changed_by == doctor.id
    assert "results just came back" in rows[0].reason


async def test_elevate_priority_initial_priority_unchanged_after_elevation(db, queue, seed, opd_visit):
    """initial_priority records what the token was ISSUED at, and must
    NOT change even after priority is elevated."""
    _dept, _room, doctor = seed
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    assert tok.initial_priority == "normal"

    updated = await service.elevate_priority(
        db, tok.id, "emergency", "condition suddenly worsened in the waiting room",
        caller_sub=doctor.keycloak_sub, caller_roles=["emergency"],
        caller_amr=[], caller_facility_id=queue.facility_id,
    )
    assert updated.priority == "emergency"
    assert updated.initial_priority == "normal"  # unchanged
    


# --------------------------------------------------------------------------- #
# Consultation close advances the queue
#
# Reported as: consultation shows "Completed" while the same patient is still
# "Waiting" in the Doctor Queue. Two screens disagreeing about one event.
#
# Cause: complete_by_visit_id() existed but nothing called it — its only other
# mention in the codebase was a commented-out example — and it matches only a
# CALLED token, so it would have 404'd on the common case anyway.
# --------------------------------------------------------------------------- #

async def test_closing_a_consultation_completes_a_waiting_token(db, queue, opd_visit):
    """The reported case: the doctor never pressed "call next"."""
    visit_id = (await opd_visit()).id
    token = await service.create_token(db, queue.id, visit_id, "normal", queue.facility_id)
    assert token.status == "waiting"

    completed = await service.complete_for_visit_if_active(db, visit_id)

    assert completed is not None, "a waiting token must still close when the consultation ends"
    assert completed.status == "completed"


async def test_closing_a_consultation_completes_a_called_token(db, queue, opd_visit):
    """And the case complete_by_visit_id() already handled."""
    visit_id = (await opd_visit()).id
    token = await service.create_token(db, queue.id, visit_id, "normal", queue.facility_id)
    token.status = "called"
    await db.flush()

    completed = await service.complete_for_visit_if_active(db, visit_id)

    assert completed is not None
    assert completed.status == "completed"


async def test_a_visit_with_no_token_closes_without_raising(db, queue):
    """IPD and teleconsult visits have no OPD token.

    complete_by_visit_id() raises 404 here. Closing a clinical note must not
    fail because the OPD queue has nothing to advance — the note is the record,
    and the queue is a convenience on top of it.
    """
    assert await service.complete_for_visit_if_active(db, uuid.uuid4()) is None


async def test_an_already_completed_token_is_not_touched_again(db, queue, opd_visit):
    """A second PATCH re-sending the same ended_at must not re-advance the
    queue. The service only matches waiting/called, so the second call is a
    no-op rather than an error."""
    visit_id = (await opd_visit()).id
    await service.create_token(db, queue.id, visit_id, "normal", queue.facility_id)

    first = await service.complete_for_visit_if_active(db, visit_id)
    second = await service.complete_for_visit_if_active(db, visit_id)

    assert first is not None and first.status == "completed"
    assert second is None


# --------------------------------------------------------------------------- #
# QA 12 Oct 2026: "Token never shows In service; wait keeps counting".
# Nothing moved a token to in_service; the first encounter of the visit now does.
# --------------------------------------------------------------------------- #

async def test_opening_the_consultation_puts_the_token_in_service(db, queue, opd_visit):
    visit_id = (await opd_visit()).id
    token = await service.create_token(db, queue.id, visit_id, "normal", queue.facility_id)
    started = await service.start_service_for_visit(db, visit_id)
    assert started.id == token.id and started.status == "in_service"
    assert started.called_at is not None, "service start is the moment the wait ends"
    completed = await service.complete_for_visit_if_active(db, visit_id)
    assert completed.status == "completed" and completed.completed_at is not None


async def test_a_token_in_service_is_what_the_clinic_card_calls_now_serving(db, queue, opd_visit):
    """QA 15 Dec 2026: GENMED-001 In Service, card read "NOW SERVING —"."""
    visit_id = (await opd_visit()).id
    token = await service.create_token(db, queue.id, visit_id, "normal", queue.facility_id)
    await service.start_service_for_visit(db, visit_id)
    await db.refresh(queue)
    assert queue.now_serving_token_id == token.id
    [row] = await service.list_queues(db, queue.facility_id, queue.service_date)
    assert row["now_serving"] == token.token_display

    # Rows from before the pointer was kept: the In Service token still shows.
    queue.now_serving_token_id = None
    await db.flush()
    [row] = await service.list_queues(db, queue.facility_id, queue.service_date)
    assert row["now_serving"] == token.token_display


async def test_starting_service_twice_changes_nothing_the_second_time(db, queue, opd_visit):
    visit_id = (await opd_visit()).id
    await service.create_token(db, queue.id, visit_id, "normal", queue.facility_id)
    first = await service.start_service_for_visit(db, visit_id)
    called_at = first.called_at
    assert await service.start_service_for_visit(db, visit_id) is None
    assert first.called_at == called_at


def test_an_unknown_age_is_not_zero():
    from datetime import date

    assert service._patient_age(None, None, date(2026, 10, 14)) is None
    assert service._patient_age(None, 0, date(2026, 10, 14)) == 0


async def test_elevate_priority_admin_override_needs_no_otp_while_mfa_is_off(
    db, queue, hod_in_department, opd_visit, monkeypatch,
):
    """MFA is off during testing: sign-in yields no OTP token, so the hod's
    admin_override must not depend on one. Every other rule still applies."""
    monkeypatch.setattr(service, "get_settings", lambda: SimpleNamespace(mfa_required=False))
    tok = await service.create_token(db, queue.id, (await opd_visit()).id, "normal", queue.facility_id)
    updated = await service.elevate_priority(
        db, tok.id, "admin_override", "VIP protocol per facility policy",
        caller_sub=hod_in_department.keycloak_sub, caller_roles=["hod"],
        caller_amr=[], caller_facility_id=queue.facility_id,
    )
    assert updated.priority == "admin_override"
