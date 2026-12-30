"""The hospital owner's eleven decisions of 30 December 2026, over HTTP."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
import sqlalchemy as sa

from app.common.config import get_settings
from tests.integration.conftest import _session_factory
from tests.integration.test_role_walkthrough import Hospital, _insert, _rows, _run

MORE_ROLES = {
    "doctor2": "doctor", "consultant": "doctor", "hod": "hod", "other_hod": "hod",
    "pathologist": "lab_tech", "pharmacist": "pharmacist",
}
WHY = "Rash after the first dose"


async def _execute(sql: str, **values) -> None:
    async with _session_factory()() as db:
        await db.execute(sa.text(sql), values)
        await db.commit()


@pytest.fixture
def hospital(client_as) -> Hospital:
    made = Hospital(client_as, MORE_ROLES)
    made.other_department = _run(_insert(
        "departments", code=f"O{uuid.uuid4().hex[:6]}", name="Orthopaedics", facility_id=made.id))
    made.home = {
        "doctor2": made.department, "consultant": made.department, "hod": made.department,
        "other_hod": made.other_department,
    }
    for name, title in (("consultant", "Senior Consultant"), ("pathologist", "Pathologist")):
        _run(_execute("UPDATE users SET designation = :title WHERE id = :id", title=title, id=made.users[name]))
    return made


def _medicine(hospital, *, admitted: bool):
    """A patient with one prescribed medicine: (patient, admission or None, item id)."""
    patient = hospital.patient()
    visit = hospital.visit(patient)
    admission = hospital.admit(patient, visit) if admitted else None
    note = hospital.note(visit, "ward_round" if admitted else "consultation")
    return patient, admission, hospital.prescribe(note["id"])["items"][0]["id"]


def _stop(hospital, name: str, item: str, expect: int = 200, reason: str = WHY):
    return hospital.call(name, "POST", f"/orders/prescriptions/items/{item}/stop", expect, json={"reason": reason})


# ---------------------------------------------------------------- N1: stop a medicine

def test_only_the_prescriber_stops_an_outpatients_medicine_and_says_why(hospital):
    _, _, item = _medicine(hospital, admitted=False)
    for name in ("doctor2", "consultant", "hod"):
        assert _stop(hospital, name, item, 403)["code"] == "not_yours_to_stop"
    for name in ("nurse", "pharmacist", "admin"):
        _stop(hospital, name, item, 403)
    for empty in ("", "   ", "--"):
        _stop(hospital, "doctor", item, 422, reason=empty)

    stopped = _stop(hospital, "doctor", item)
    assert (stopped["status"], stopped["stop_reason"], stopped["stopped_by_name"]) == ("stopped", WHY, "Test Doctor")
    assert _stop(hospital, "doctor", item, 409)["code"] == "medicine_already_stopped"
    [entry] = _rows("SELECT reason, user_id FROM audit_logs WHERE resource_id = :id AND reason IS NOT NULL",
                    id=uuid.UUID(item))
    assert (entry["reason"], entry["user_id"]) == (WHY, hospital.users["doctor"])


@pytest.mark.parametrize("name", ["consultant", "hod"])
def test_the_consultant_and_head_of_the_wards_department_stop_an_inpatients_medicine(hospital, name):
    _, _, item = _medicine(hospital, admitted=True)
    assert _stop(hospital, "doctor2", item, 403)["code"] == "not_yours_to_stop", "no consultant's title"
    assert _stop(hospital, "other_hod", item, 403)["code"] == "not_yours_to_stop", "another department"
    assert _stop(hospital, name, item)["status"] == "stopped"


def test_another_hospitals_medicine_does_not_exist_here(hospital, client_as):
    _, _, item = _medicine(Hospital(client_as), admitted=False)
    assert _stop(hospital, "doctor", item, 404)["code"] == "medicine_not_found"


def test_doses_already_given_stay_and_no_later_dose_can_be_recorded(hospital):
    patient, admission, item = _medicine(hospital, admitted=True)

    def dose(expect: int, minutes_ago: int = 0, **extra):
        return hospital.call("nurse", "POST", "/nursing/medication-administrations", expect, json={
            "prescription_item_id": item, "admission_id": admission, "patient_id": str(patient),
            "status": "given", "dose_given": "500 mg", **extra,
            **({"administered_at": (datetime.now(UTC) - timedelta(minutes=minutes_ago)).isoformat()}
               if minutes_ago else {})})

    given = dose(201, 100)
    _stop(hospital, "doctor", item)
    assert dose(409)["code"] == "medicine_stopped"
    # Given before the stop and written down after it.
    late = dose(201, 10)
    kept = hospital.call("nurse", "GET", f"/nursing/admissions/{admission}/medication-administrations")
    assert {row["id"] for row in kept} == {given["id"], late["id"]}
    chart = str(hospital.call("doctor", "GET", f"/admissions/{admission}/chart"))
    assert WHY in chart and "Test Doctor" in chart
    # A mistake in what was given before can still be put right.
    fixed = dose(201, is_correction=True, correction_of_id=given["id"], correction_reason="Half a tablet was given",
                 dose_given="250 mg")
    assert fixed["administered_at"] == given["administered_at"]


# ---------------------------------------------------------------- N15: change a released result

@pytest.fixture
def released(hospital):
    patient = hospital.patient()
    order = hospital.call("doctor", "POST", "/orders", 201, json={
        "encounter_id": hospital.note(hospital.visit(patient))["id"], "patient_id": str(patient),
        "created_by": str(hospital.users["doctor"]), "order_type": "lab", "priority": "routine"})["id"]
    item = hospital.call("doctor", "POST", f"/pathology/order-items?order_id={order}", 201,
                         json={"test_name": "Fasting blood sugar", "sample_type": "blood"})["id"]
    path = f"/pathology/order-items/{item}"
    hospital.call("lab1", "PUT", f"{path}/sample-collection", json={"barcode": f"HR-{uuid.uuid4().hex[:10]}"})
    hospital.call("lab1", "POST", f"{path}/results", 201, json={"result_data": {"Sugar": 96}})
    hospital.call("lab2", "PUT", f"{path}/results/verify", json={})
    return item


def _amend(hospital, item: str, value: int = 69, expect: int = 202, **extra):
    return hospital.call("lab1", "PUT", f"/pathology/order-items/{item}/results/amend", expect, json={
        "result_data": {"Sugar": value}, "amendment_reason": "Digits were swapped", **extra})


def _history(hospital, item: str, name: str = "doctor"):
    return hospital.call(name, "GET", f"/pathology/order-items/{item}/results/history")


def test_a_corrected_result_waits_for_a_second_person_and_keeps_the_original(hospital, released):
    _amend(hospital, released, expect=422, amendment_reason=" ")
    correction = _amend(hospital, released)
    assert (correction["status"], correction["can_approve"], correction["approver_exists"]) == ("pending", False, True)
    assert _amend(hospital, released, 70, 409)["code"] == "correction_pending"

    # The ward keeps the released value and hears only that a change is waiting.
    seen = _history(hospital, released)
    [current] = [row for row in seen["items"] if row["is_current"]]
    assert (current["status"], current["result_data"]["Sugar"]) == ("final", 96)
    assert seen["pending_correction"]["proposed_data"] is None

    approve = f"/pathology/result-corrections/{correction['id']}/approve"
    assert hospital.call("lab1", "POST", approve, 403)["code"] == "second_person_required"
    assert hospital.call("lab2", "POST", approve, 403)["code"] == "not_an_approver"
    hospital.call("nurse", "POST", approve, 403)
    hospital.call("pathologist", "POST", approve)
    assert hospital.call("pathologist", "POST", approve, 409)["code"] == "correction_decided"

    versions = {row["version"]: row for row in _history(hospital, released)["items"]}
    assert (versions[1]["status"], versions[1]["is_current"], versions[1]["result_data"]["Sugar"]) == ("final", False, 96)
    now = versions[2]
    assert (now["status"], now["is_current"], now["result_data"]["Sugar"]) == ("corrected", True, 69)
    assert (now["created_by_name"], now["approved_by_name"]) == ("Test Lab1", "Test Pathologist")

    page = hospital.call("doctor", "GET", f"/pathology/order-items/{released}/report").text
    for text in ("CORRECTED REPORT", "Digits were swapped", "Test Pathologist", "Sugar: 96"):
        assert text in page


def test_a_refused_correction_changes_nothing(hospital, released):
    path = f"/pathology/result-corrections/{_amend(hospital, released)['id']}/reject"
    hospital.call("lab2", "POST", path, 403, json={"reason": "Not needed"})
    hospital.call("pathologist", "POST", path, 422, json={"reason": ""})
    hospital.call("pathologist", "POST", path, json={"reason": "The first value was right"})
    [only] = _history(hospital, released)["items"]
    assert (only["status"], only["is_current"]) == ("final", True)
    # And the person who entered one can take it back.
    again = _amend(hospital, released)
    hospital.call("lab1", "POST", f"/pathology/result-corrections/{again['id']}/reject", json={"reason": "My mistake"})


def test_the_lab_hears_when_nobody_can_approve(hospital, released):
    _run(_execute("UPDATE users SET designation = 'Lab Technician' WHERE id = :id", id=hospital.users["pathologist"]))
    assert _amend(hospital, released)["approver_exists"] is False


def test_another_hospital_sees_no_correction(hospital, released, client_as):
    correction = _amend(hospital, released)["id"]
    other = Hospital(client_as, MORE_ROLES)
    assert other.call("pathologist", "GET", "/pathology/result-corrections")["items"] == []
    other.call("pathologist", "POST", f"/pathology/result-corrections/{correction}/approve", 404)


# ---------------------------------------------------------------- N75: a critical alert needs a note

def test_a_critical_alert_is_not_acknowledged_without_a_note(hospital):
    path = f"/pathology/critical-alerts/{uuid.uuid4()}/acknowledge"
    for body in ({}, {"acknowledgement_note": None}, {"acknowledgement_note": "ok"},
                 {"acknowledgement_note": "  seen    "}, {"acknowledgement_note": ".........."}):
        hospital.call("doctor", "POST", path, 422, json=body)
    # A real note gets as far as looking for the alert.
    hospital.call("doctor", "POST", path, 404, json={"acknowledgement_note": "Doctor told by phone"})


# ---------------------------------------------------------------- N14: controlled medicines

def test_the_public_stock_page_never_names_a_controlled_medicine(hospital):
    _run(_execute("UPDATE facilities SET publish_pharmacy_stock = true WHERE id = :id", id=hospital.id))
    shelf = _run(_insert("stock_locations", facility_id=hospital.id, name="Pharmacy", location_type="pharmacy"))
    for name, controlled in (("Plain tablet", False), ("Guarded ampoule", True)):
        item = _run(_insert("inventory_items", name=f"{name} {uuid.uuid4().hex[:6]}", item_type="medicine",
                            is_controlled_drug=controlled, reorder_level=0, is_active=True))
        _run(_insert("inventory_batches", item_id=item, stock_location_id=shelf, batch_number="B1", quantity=20,
                     reserved_quantity=0,
                     expiry_date=(datetime.now(UTC) + timedelta(days=300)).date()))
    page = hospital.call("nurse", "GET", f"/public/pharmacy-stock/{hospital.id}")
    assert [item["name"].rsplit(" ", 1)[0] for item in page["items"]] == ["Plain tablet"]
    assert "Guarded" not in str(page)
    assert (page["in_stock"], page["low"]) == (1, 0)


# ---------------------------------------------------------------- AUD-B4: outbox events off

@pytest.mark.parametrize(("switched_on", "written"), [(False, 0), (True, 1)])
def test_outbox_events_are_written_only_when_switched_on(hospital, monkeypatch, switched_on, written):
    assert type(get_settings()).model_fields["outbox_events_enabled"].default is False
    monkeypatch.setattr(get_settings(), "outbox_events_enabled", switched_on)
    patient = hospital.patient()
    admission = hospital.admit(patient, hospital.visit(patient))
    hospital.call("doctor", "POST", f"/admissions/{admission}/discharge", json={
        "discharged_at": datetime.now(UTC).isoformat(), "discharge_type": "discharged",
        "discharge_summary": "Rested and well.", "acknowledge_incomplete_checklist": True,
        "acknowledge_no_doctor_decision": True})
    found = _rows("SELECT id FROM outbox_events WHERE facility_id = :id "
                  "AND event_type = 'discharge_summary_bundle_built'", id=hospital.id)
    assert len(found) == written
    assert hospital.call("admin", "GET", "/outbox/metrics")["events_enabled"] is switched_on
    if not switched_on:
        assert hospital.call("admin", "POST", f"/outbox/dead-letter/{uuid.uuid4()}/replay", 409)["code"] == "outbox_off"


# ---------------------------------------------------------------- REC-CTR: optional counters

def test_counters_are_off_until_the_admin_lists_them(hospital):
    def visit(expect: int, **extra):
        return hospital.call("receptionist", "POST", "/visits", expect, json={
            "patient_id": str(hospital.patient()), "department_id": str(hospital.department), "visit_type": "opd",
            **extra})

    def me():
        return hospital.call("receptionist", "GET", "/users/me")["facility"]["reception_counters"]

    path, names = "/facility/reception-counters", ["Counter 1", "Pharmacy Billing"]
    assert me() == []
    visit(201)
    assert visit(422, reception_counter="Counter 1")["code"] == "unknown_counter"

    hospital.call("receptionist", "PUT", path, 403, json={"counters": names})
    for wrong in (["Counter 1", "counter 1"], [" "], ["A\nB"], ["x" * 51], [f"C{n}" for n in range(21)]):
        hospital.call("admin", "PUT", path, 422, json={"counters": wrong})
    hospital.call("admin", "PUT", path, json={"counters": names})
    assert me() == names
    visit(201)
    taken = visit(201, reception_counter="Pharmacy Billing")
    assert _rows("SELECT reception_counter FROM visits WHERE id = :id", id=uuid.UUID(taken["id"]))[0][
        "reception_counter"] == "Pharmacy Billing"
    waiting = hospital.call("receptionist", "GET", "/queue/visits-without-tokens")
    assert "Pharmacy Billing" in str(waiting)

    hospital.call("admin", "PUT", path, json={"counters": []})
    assert me() == []


# ---------------------------------------------------------------- WB-Q2: a department per bed

def test_a_bed_can_belong_to_another_department_than_its_ward(hospital):
    ward = _run(_insert("wards", name="Mixed Ward", facility_id=hospital.id, department_id=hospital.department,
                        is_active=True))
    beds = [_run(_insert("beds", ward_id=ward, bed_number=f"M-0{n}", status="vacant")) for n in (1, 2)]
    path = f"/wards/{ward}/beds/{beds[1]}/department"

    def shown(name: str) -> list[str]:
        return [bed["bed_number"] for bed in hospital.call(name, "GET", f"/wards/{ward}/beds")["items"]]

    assert shown("hod") == ["M-01", "M-02"]
    hospital.call("other_hod", "GET", f"/wards/{ward}/beds", 404)
    hospital.call("nurse", "PATCH", path, 403, json={"department_id": str(hospital.other_department)})
    hospital.call("admin", "PATCH", path, 404, json={"department_id": str(uuid.uuid4())})
    hospital.call("admin", "PATCH", path, json={"department_id": str(hospital.other_department)})
    assert shown("other_hod") == ["M-02"]
    assert shown("hod") == ["M-01", "M-02"], "the ward's own head keeps the whole ward"
    [first, second] = hospital.call("nurse", "GET", f"/wards/{ward}/beds")["items"]
    assert (first["department_name"], second["department_name"]) == (None, "Orthopaedics")

    # The ward's own department is the default, not a second place to store it.
    hospital.call("admin", "PATCH", path, json={"department_id": str(hospital.department)})
    assert _rows("SELECT department_id FROM beds WHERE id = :id", id=beds[1])[0]["department_id"] is None


def test_a_women_only_ward_refuses_a_man(hospital):
    ward = _run(_insert("wards", name="Female General Ward", facility_id=hospital.id, is_active=True,
                        department_id=hospital.department, allowed_sex="female"))
    bed = _run(_insert("beds", ward_id=ward, bed_number="F-01", status="vacant"))
    for sex, expect in (("male", 409), ("female", 201)):
        patient = hospital.patient(sex=sex)
        refusal = hospital.call("doctor", "POST", "/admissions", expect, json={
            "visit_id": hospital.visit(patient), "patient_id": str(patient), "ward_id": str(ward),
            "bed_id": str(bed), "admitted_at": datetime.now(UTC).isoformat(), "reason": "Observation"})
        if expect == 409:
            assert refusal["code"] == "ward_sex_ineligible"


# ---------------------------------------------------------------- N12: incident review

def test_a_head_of_department_reviews_only_their_own_incidents(hospital):
    def report(**where) -> str:
        return hospital.call("nurse", "POST", "/nursing/incidents", 201, json={
            "incident_type": "patient_fall", "severity": "no_harm", "occurred_at": datetime.now(UTC).isoformat(),
            "description": "Slipped beside the bed", "immediate_action": "Examined by the doctor", **where})["id"]

    patient = hospital.patient()
    admission = hospital.admit(patient, hospital.visit(patient))
    # A report that names only the patient's stay belongs to the ward they lie in.
    ours, by_stay, nowhere = report(department_id=str(hospital.department)), report(admission_id=admission), report()

    def listed(name: str) -> set[str]:
        return {row["id"] for row in hospital.call(name, "GET", "/nursing/incidents")}

    assert listed("hod") == {ours, by_stay}
    assert listed("other_hod") == set()
    assert listed("admin") == {ours, by_stay, nowhere}

    path, closing = f"/nursing/incidents/{ours}/review", {
        "status": "closed", "root_cause": "Wet floor", "corrective_action": "Floor signs put up"}
    hospital.call("other_hod", "PATCH", path, 404, json=closing)
    hospital.call("nurse", "PATCH", path, 403, json=closing)
    hospital.call("hod", "PATCH", path, 422, json={"status": "closed"})
    closed = hospital.call("hod", "PATCH", path, json=closing)
    assert (closed["status"], closed["root_cause"], closed["department_name"]) == ("closed", "Wet floor", "General")
