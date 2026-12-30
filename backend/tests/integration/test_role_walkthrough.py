"""What a walk through the product as each role turned up (December 2026).

Every hospital here is new, so the tests need no order and no clean database.
Each one drives the HTTP routes as the role that does the work.
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import pytest
import sqlalchemy as sa

from app.auth.deps import AuthUser, DbUser, get_current_db_user, get_current_user
from app.main import app
from tests.integration.conftest import _session_factory

ROLES = {
    "receptionist": "receptionist", "doctor": "doctor", "nurse": "nurse", "nurse2": "nurse",
    "lab1": "lab_tech", "lab2": "lab_tech", "billing": "billing", "admin": "admin",
    "auditor": "auditor", "supervisor1": "supervisor", "supervisor2": "supervisor", "patient": "patient",
}


async def _insert(table: str, **values) -> uuid.UUID:
    values.setdefault("id", uuid.uuid4())
    async with _session_factory()() as db:
        await db.execute(sa.text(
            f"INSERT INTO {table} ({', '.join(values)}) VALUES ({', '.join(':' + key for key in values)})"), values)
        await db.commit()
    return values["id"]


def _run(work):
    return asyncio.run(work)


def _rows(sql: str, **values):
    async def read():
        async with _session_factory()() as db:
            return (await db.execute(sa.text(sql), values)).mappings().all()
    return _run(read())


class Hospital:
    """One new hospital with a login per role, and per name in `more_roles`."""

    def __init__(self, client_as, more_roles: dict[str, str] | None = None):
        self._client_as = client_as
        self.roles = {**ROLES, **(more_roles or {})}
        #: Home department by login; most have none.
        self.home: dict[str, uuid.UUID] = {}
        tag = uuid.uuid4().hex[:8]
        self.id = _run(_insert("facilities", code=f"RW{tag}", name="Walkthrough Hospital", state_code="KA",
                               timezone="Asia/Kolkata", block="Test Block", district="Test District"))
        self.department = _run(_insert("departments", code=f"D{tag[:6]}", name="General", facility_id=self.id))
        self.users = {
            name: _run(_insert("users", keycloak_sub=f"rw-{name}-{tag}", username=f"rw-{name}-{tag}",
                               full_name=f"Test {name.title()}", facility_id=self.id))
            for name in self.roles
        }
        self._tag = tag
        _run(_insert("charge_master", facility_id=self.id, charge_code="REGISTRATION", description="Registration",
                     charge_category="registration", unit_price=100, effective_from=datetime(2020, 1, 1).date(),
                     is_active=True, created_by=self.users["admin"]))

    def as_(self, name: str):
        sub, role = f"rw-{name}-{self._tag}", self.roles[name]
        user = AuthUser(sub=sub, username=sub, roles=[role])
        client = self._client_as(user)
        app.dependency_overrides[get_current_user] = lambda: user
        app.dependency_overrides[get_current_db_user] = lambda: DbUser(
            id=self.users[name], keycloak_sub=sub, username=sub, facility_id=self.id, roles=[role],
            department_id=self.home.get(name))
        return client

    def call(self, name: str, method: str, path: str, expect: int = 200, **kwargs):
        client = self.as_(name)
        headers = {"Idempotency-Key": str(uuid.uuid4()), **kwargs.pop("headers", {})}
        reply = client.request(method, f"/api/v1{path}", headers=headers, **kwargs)
        assert reply.status_code == expect, reply.text
        if "json" not in reply.headers.get("content-type", ""):
            return reply
        body = reply.json()
        return body["data"] if expect < 400 else body["error"].get("detail")

    def patient(self, name: str = "Meena Kumari Test", **extra) -> uuid.UUID:
        return _run(_insert("patients", **{
            "full_name": name, "sex": "female", "age_years": 40, "identity_path": "demographics_only",
            "facility_id": self.id, "created_by": self.users["receptionist"],
            "uhid": f"RW-{uuid.uuid4().hex[:12]}", **extra}))

    def visit(self, patient: uuid.UUID, kind: str = "opd") -> str:
        return self.call("receptionist", "POST", "/visits", 201, json={
            "patient_id": str(patient), "created_by": str(self.users["receptionist"]),
            "facility_id": str(self.id), "department_id": str(self.department), "visit_type": kind,
            "visit_date": datetime.now(UTC).isoformat()})["id"]

    def note(self, visit: str, kind: str = "consultation", expect: int = 201, **fields):
        return self.call("doctor", "POST", "/encounters", expect, json={
            "visit_id": visit, "provider_user_id": str(self.users["doctor"]),
            "created_by": str(self.users["doctor"]), "encounter_type": kind, **fields})

    def write(self, note: dict, **fields) -> dict:
        return self.call("doctor", "PATCH", f"/encounters/{note['id']}",
                         headers={"If-Match": str(note["row_version"])}, json=fields)

    def admit(self, patient: uuid.UUID, visit: str) -> str:
        ward = _run(_insert("wards", name="Test Ward", facility_id=self.id, department_id=self.department,
                            is_active=True))
        bed = _run(_insert("beds", ward_id=ward, bed_number="T-01", status="vacant"))
        return self.call("doctor", "POST", "/admissions", 201, json={
            "visit_id": visit, "patient_id": str(patient), "ward_id": str(ward), "bed_id": str(bed),
            "admitted_at": (datetime.now(UTC) - timedelta(hours=2)).isoformat(), "reason": "Observation"})["id"]

    def prescribe(self, encounter: str) -> dict:
        return self.call("doctor", "POST", "/orders/prescriptions", 201, json={
            "encounter_id": encounter, "items": [{
                "medicine_name": "Paracetamol", "dosage": "500 mg", "frequency": "TDS",
                "duration_days": 3, "route": "oral"}]})


@pytest.fixture
def hospital(client_as) -> Hospital:
    return Hospital(client_as)


def test_a_ward_round_needs_an_admitted_patient_and_shows_on_the_ward_chart(hospital):
    patient = hospital.patient()
    visit = hospital.visit(patient)
    assert hospital.note(visit, "ward_round", 409)["code"] == "patient_not_admitted"

    admission = hospital.admit(patient, visit)
    note = hospital.note(visit, "ward_round")
    hospital.write(note, assessment="Better", plan="Go on with fluids")
    chart = hospital.call("nurse", "GET", f"/admissions/{admission}/chart")
    assert chart["admission"]["visit_id"] == visit
    [ward_round] = chart["ward_rounds"]
    assert (ward_round["id"], ward_round["doctor_name"], ward_round["plan"]) == (
        note["id"], "Test Doctor", "Go on with fluids")

    # The patient came through outpatients and keeps that visit.
    seen = hospital.call("doctor", "GET", "/doctor-view/patients")["totals"]
    assert (seen["ipd"], seen["opd"]) == (1, 0)


def test_the_same_dose_twice_is_asked_about_and_a_mistake_can_be_taken_back(hospital):
    patient = hospital.patient()
    visit = hospital.visit(patient)
    admission = hospital.admit(patient, visit)
    item = hospital.prescribe(hospital.note(visit, "ward_round")["id"])["items"][0]["id"]

    def dose(expect: int, **extra):
        return hospital.call("nurse", "POST", "/nursing/medication-administrations", expect, json={
            "prescription_item_id": item, "admission_id": admission, "patient_id": str(patient),
            "status": "given", "dose_given": "500 mg", **extra})

    first = dose(201)
    refusal = dose(409)
    assert refusal["code"] == "dose_recently_given" and refusal["given_at"]
    second = dose(201, confirm_repeat=True)

    # Only a correction may say that an entry was a mistake.
    dose(422, status="entered_in_error", reason="Saved for the wrong patient")
    for entry in (second, first):
        dose(201, status="entered_in_error", is_correction=True, correction_of_id=entry["id"],
             correction_reason="Saved for the wrong patient")
    # Both entries are withdrawn, so the real dose isn't a repeat.
    dose(201)


def test_the_ward_sees_what_is_open_before_a_discharge_and_prints_the_summary(hospital):
    patient = hospital.patient("Asha <b>Test</b>")
    visit = hospital.visit(patient)
    admission = hospital.admit(patient, visit)
    hospital.prescribe(hospital.note(visit, "ward_round")["id"])

    check = hospital.call("nurse", "GET", f"/admissions/{admission}/discharge-check")
    assert check["doctor_decision_required"] is True and check["doctor_decision"] is None
    assert check["open_checklist_items"] and check["bill_status"] == "not_issued"
    assert hospital.call("doctor", "GET", f"/admissions/{admission}/discharge-check")[
        "doctor_decision_required"] is False

    early = hospital.call("nurse", "GET", f"/admissions/{admission}/discharge-summary/print", 409)
    assert early["code"] == "not_discharged"

    leave = {"discharged_at": datetime.now(UTC).isoformat(), "discharge_type": "discharged",
             "discharge_summary": "Rested and well.", "acknowledge_incomplete_checklist": True}
    refusal = hospital.call("nurse", "POST", f"/admissions/{admission}/discharge", 422, json=leave)
    assert refusal["code"] == "doctor_decision_missing"

    hospital.call("doctor", "POST", "/admissions/dispositions", 201, json={
        "patient_id": str(patient), "visit_id": visit, "disposition_type": "discharge", "reason": "Recovered"})
    decision = hospital.call("nurse", "GET", f"/admissions/{admission}/discharge-check")["doctor_decision"]
    assert (decision["doctor_name"], decision["reason"]) == ("Test Doctor", "Recovered")
    hospital.call("nurse", "POST", f"/admissions/{admission}/discharge", json=leave)

    page = hospital.call("nurse", "GET", f"/admissions/{admission}/discharge-summary/print").text
    for text in ("Walkthrough Hospital", "Rested and well.", "Paracetamol", "Asha &lt;b&gt;Test&lt;/b&gt;"):
        assert text in page
    [left] = hospital.call("nurse", "GET", "/admissions/discharges")
    assert (left["patient_name"], left["ward_name"], left["bed_number"]) == (
        "Asha <b>Test</b>", "Test Ward", "T-01")


def test_a_ward_can_discharge_without_a_doctors_request_when_it_says_so(hospital):
    patient = hospital.patient()
    visit = hospital.visit(patient)
    admission = hospital.admit(patient, visit)
    hospital.call("nurse", "POST", f"/admissions/{admission}/discharge", json={
        "discharged_at": datetime.now(UTC).isoformat(), "discharge_type": "discharged",
        "discharge_summary": "Told by phone.", "acknowledge_incomplete_checklist": True,
        "acknowledge_no_doctor_decision": True})
    assert _rows("SELECT id FROM audit_logs WHERE patient_id = :id "
                 "AND jsonb_exists(new_value::jsonb, 'without_doctor_decision')", id=patient)


def test_a_transfer_decided_on_the_ward_round_reaches_the_ward(hospital):
    patient = hospital.patient()
    visit = hospital.visit(patient)
    admission = hospital.admit(patient, visit)
    note = hospital.note(visit, "ward_round")["id"]
    hospital.call("doctor", "POST", "/admissions/dispositions", 201, json={
        "patient_id": str(patient), "visit_id": visit, "encounter_id": note,
        "disposition_type": "transfer", "reason": "Needs a heart centre"})

    [waiting] = hospital.call("nurse", "GET", "/admissions/to-discharge")
    assert (waiting["admission_id"], waiting["disposition_type"], waiting["reason"]) == (
        admission, "transfer", "Needs a heart centre")
    [decision] = hospital.call("doctor", "GET", f"/admissions/dispositions?encounter_id={note}")
    assert (decision["disposition_type"], decision["status"]) == ("transfer", "pending")
    assert hospital.call("doctor", "GET", f"/admissions/dispositions?encounter_id={uuid.uuid4()}") == []

    hospital.call("nurse", "POST", f"/admissions/{admission}/discharge", json={
        "discharged_at": datetime.now(UTC).isoformat(), "discharge_type": "transferred",
        "discharge_summary": "Sent on by ambulance.", "destination_facility_name": "City Heart Centre",
        "acknowledge_incomplete_checklist": True})
    [decision] = hospital.call("doctor", "GET", f"/admissions/dispositions?encounter_id={note}")
    assert decision["status"] == "transferred"


def test_a_test_ordered_by_name_gets_a_code_and_its_order_closes_with_the_result(hospital):
    patient = hospital.patient()
    visit = hospital.visit(patient)
    order = hospital.call("doctor", "POST", "/orders", 201, json={
        "encounter_id": hospital.note(visit)["id"], "patient_id": str(patient),
        "created_by": str(hospital.users["doctor"]), "order_type": "lab", "priority": "routine"})["id"]
    items = [
        hospital.call("doctor", "POST", f"/pathology/order-items?order_id={order}", 201,
                      json={"test_name": name, "sample_type": "blood"})
        for name in ("Complete blood count", "Fasting blood sugar")
    ]
    assert [item["test_code"] for item in items] == ["CBC", "FASTING_BLOOD_SUGAR"]

    def state():
        return _rows("SELECT status, completed_at FROM orders WHERE id = :id", id=uuid.UUID(order))[0]

    for number, item in enumerate(items):
        assert state()["completed_at"] is None, "one test is still open"
        path = f"/pathology/order-items/{item['id']}"
        hospital.call("lab1", "PUT", f"{path}/sample-collection", json={"barcode": f"RW-{uuid.uuid4().hex[:10]}"})
        hospital.call("lab1", "POST", f"{path}/results", 201, json={
            "result_data": {"Sugar": {"value": "96", "unit": "mg/dL", "reference_range": "70 – 100"}}
            if number else {"hemoglobin_g_dl": 13.5, "wbc": 7.2, "plt": 250.0, "rbc": 4.8}})
        hospital.call("lab2", "PUT", f"{path}/results/verify", json={})
    assert state()["status"] == "completed"

    # The desk reads which code to add to the tariff.
    bill = hospital.call("billing", "POST", f"/billing/visits/{visit}/invoice/build", json={"dry_run": False})
    version = _rows("SELECT row_version FROM invoices WHERE id = :id", id=uuid.UUID(bill["invoice_id"]))
    refusal = hospital.call("billing", "POST", f"/billing/invoices/{bill['invoice_id']}/issue", 409,
                            headers={"If-Match": str(version[0]["row_version"])})
    assert any("(code FASTING_BLOOD_SUGAR)" in line for line in refusal["unpriced"])

    page = hospital.call("doctor", "GET", f"/pathology/order-items/{items[1]['id']}/report")
    text = page.text if hasattr(page, "text") else str(page)
    assert "mg/dL" in text and "70 – 100" in text


def _portal(hospital) -> uuid.UUID:
    patient = hospital.patient()
    _run(_insert("patient_portal_bindings", user_id=hospital.users["patient"], patient_id=patient,
                 facility_id=hospital.id, verification_method="in_person_document",
                 verification_reference="TEST", verified_by=hospital.users["admin"]))
    return patient


def test_a_patient_reads_only_verified_results_and_only_what_was_written(hospital):
    patient = _portal(hospital)
    visit = hospital.visit(patient)
    note = hospital.note(visit)
    order = hospital.call("doctor", "POST", "/orders", 201, json={
        "encounter_id": note["id"], "patient_id": str(patient), "created_by": str(hospital.users["doctor"]),
        "order_type": "lab", "priority": "routine"})["id"]
    item = hospital.call("doctor", "POST", f"/pathology/order-items?order_id={order}", 201,
                         json={"test_name": "Fasting blood sugar", "sample_type": "blood"})["id"]
    path = f"/pathology/order-items/{item}"
    hospital.call("lab1", "PUT", f"{path}/sample-collection", json={"barcode": f"RW-{uuid.uuid4().hex[:10]}"})
    hospital.call("lab1", "POST", f"{path}/results", 201, json={"result_data": {"Sugar": 96}})

    def documents():
        return hospital.call("patient", "GET", "/patient-portal/me/documents")

    waiting = documents()
    assert item not in str(waiting), "an entered result still waits for a second lab professional"
    hospital.call("lab2", "PUT", f"{path}/results/verify", json={})
    assert item in str(documents())
    detail = hospital.call("patient", "GET", f"/patient-portal/me/documents/lab_report/{item}")
    assert detail["facility_name"] == "Walkthrough Hospital"
    assert detail["facility_address"] == "Test Block, Test District"
    assert detail["content"]["rows"] == [
        {"name": "Sugar", "value": "96", "unit": None, "reference_range": None, "flag": None}]


def test_a_patient_raises_a_concern_and_the_hospital_register_names_the_patient(hospital):
    _portal(hospital)
    page = hospital.call("patient", "GET", "/patient-portal/me/data-protection")
    assert page == {"officer_name": None, "officer_contact": None, "response_days": 90, "concerns": []}
    body = {"concern_type": "access", "description": "Please send my record"}
    hospital.call("patient", "POST", "/patient-portal/me/concerns", 422, json={**body, "description": "  "})
    raised = [hospital.call("patient", "POST", "/patient-portal/me/concerns", 201, json=body) for _ in range(5)]
    assert hospital.call("patient", "POST", "/patient-portal/me/concerns", 409, json=body)[
        "code"] == "too_many_open_concerns"
    answer_by = datetime.fromisoformat(raised[0]["answer_by"])
    assert timedelta(days=89) < answer_by - datetime.now(UTC) <= timedelta(days=90)

    register = hospital.call("admin", "GET", "/dpdp/grievances")["items"]
    assert len(register) == 5
    assert {row["patient_name"] for row in register} == {"Meena Kumari Test"}
    assert len(hospital.call("patient", "GET", "/patient-portal/me/data-protection")["concerns"]) == 5


def test_the_officer_list_offers_staff_and_the_auditor_reads_a_name(hospital, monkeypatch):
    async def members(role: str) -> frozenset[str]:
        return frozenset({f"rw-patient-{hospital._tag}"} if role == "patient" else ())

    monkeypatch.setattr("app.dpdp.router.realm_role_members", members)
    names = {row["full_name"] for row in hospital.call("admin", "GET", "/dpdp/dpo/candidates")}
    assert "Test Nurse" in names and "Test Patient" not in names
    hospital.call("admin", "POST", "/dpdp/dpo", 201, json={
        "user_id": str(hospital.users["admin"]), "appointed_at": datetime.now(UTC).isoformat(),
        "published_contact": "privacy@hospital.example", "contact_published": True})
    assert hospital.call("auditor", "GET", "/dpdp/dpo")["user_name"] == "Test Admin"
    _portal(hospital)
    page = hospital.call("patient", "GET", "/patient-portal/me/data-protection")
    assert (page["officer_name"], page["officer_contact"]) == ("Test Admin", "privacy@hospital.example")


def test_a_supervisor_finds_the_emergency_charts_that_need_a_permanent_number(hospital):
    patient = hospital.call("nurse", "POST", "/emergency/patients", 201,
                            json={"sex": "male", "age_years": 50})["id"]
    triage_visit = hospital.visit(uuid.UUID(patient), "emergency")
    before = hospital.call("doctor", "GET", "/emergency/worklist")
    assert [(row["acuity_level"], row["chief_complaint"]) for row in before] == [(None, None)]
    hospital.call("nurse", "POST", "/emergency/triages", 201, json={
        "patient_id": patient, "visit_id": triage_visit, "acuity_level": "emergent",
        "chief_complaint": "Chest pain"})
    [row] = hospital.call("doctor", "GET", "/emergency/worklist")
    assert (row["acuity_level"], row["chief_complaint"]) == ("emergent", "Chest pain")

    def cases(who):
        return hospital.call(who, "GET", "/emergency/patients/identity-cases")

    hospital.call("nurse", "GET", "/emergency/patients/identity-cases", 403)
    assert [case["patient_id"] for case in cases("supervisor1")["to_request"]] == [patient]
    hospital.call("supervisor1", "POST", f"/emergency/patients/{patient}/promote", 201, json={"reason": "Identified"})
    [own], [other] = cases("supervisor1")["pending"], cases("supervisor2")["pending"]
    assert own["promotion"]["requested_by_name"] == "Test Supervisor1"
    assert (own["promotion"]["can_approve"], other["promotion"]["can_approve"]) == (False, True)
    hospital.call("supervisor2", "POST", f"/emergency/patients/promotions/{other['promotion']['id']}/approve")
    after = cases("supervisor1")
    assert not after["to_request"] and not after["pending"]
    [done] = after["approved"]
    assert done["uhid"] and done["promotion"]["can_unmerge"] is True
    assert cases("supervisor2")["approved"][0]["promotion"]["can_unmerge"] is False


def test_a_finished_consultation_is_not_a_waiting_patient(hospital):
    waiting, with_doctor, done = (hospital.visit(hospital.patient(f"Patient {name}")) for name in "ABC")
    hospital.note(with_doctor)
    hospital.write(hospital.note(done), chief_complaint="Cough", assessment="Well", note_status="stored",
                   ended_at=datetime.now(UTC).isoformat())
    summary = hospital.call("supervisor1", "GET", "/reports/receptionist-summary")
    assert {key: summary[key] for key in ("total_registered", "waiting", "in_consultation", "completed")} == {
        "total_registered": 3, "waiting": 1, "in_consultation": 1, "completed": 1}


def test_a_first_name_finds_the_patient_and_a_shared_word_does_not(hospital):
    hospital.patient("Meena Kumari Joshi", age_years=None, dob=datetime(1990, 5, 4).date())

    def found(name: str) -> list[str]:
        reply = hospital.call("receptionist", "POST", "/patients/search",
                              json={"full_name": name, "dob": "1990-05-04"})
        return [row["full_name"] for row in reply["items"]]

    assert found("Meena") == ["Meena Kumari Joshi"]
    assert found("Meena Verma") == []


def test_the_photo_is_served_on_the_applications_own_address(hospital, monkeypatch):
    from app.files import service as files

    async def stored(_record, *, max_bytes: int) -> bytes:
        return b"\xff\xd8\xff\xe0" + b"0" * 32

    monkeypatch.setattr(files, "read_file_bytes", stored)
    without = hospital.patient()
    hospital.call("receptionist", "GET", f"/patients/{without}/photo/content", 404)
    photo = _run(_insert("files", facility_id=hospital.id, bucket="hd-files", object_key=f"photos/{uuid.uuid4()}",
                         original_name="face.jpg", content_type="image/jpeg", size_bytes=36, sha256="0" * 64,
                         uploaded_by=hospital.users["receptionist"]))
    patient = hospital.patient(photo_file_id=photo)
    reply = hospital.call("receptionist", "GET", f"/patients/{patient}/photo/content")
    assert reply.headers["content-type"] == "image/jpeg"
    assert reply.headers["cache-control"] == "private, no-store"

    elsewhere = Hospital(hospital._client_as)
    elsewhere.call("receptionist", "GET", f"/patients/{patient}/photo/content", 404)


def test_the_lab_finds_a_crossmatch_recipient_by_number_only(hospital):
    mobile = f"98{uuid.uuid4().int % 10**8:08d}"
    found = {"mobile": mobile, "page": 1, "page_size": 5}
    patient = hospital.call("receptionist", "POST", "/patients", 201, json={
        "full_name": "Sunita Rao", "sex": "female", "age_years": 34, "mobile": mobile,
        "identity_path": "demographics_only"})["id"]

    reply = hospital.call("lab1", "POST", "/patients/search", json=found)
    assert [row["id"] for row in reply["items"]] == [patient]

    hospital.call("lab1", "POST", "/patients/search", 403, json={"full_name": "Sunita Rao", "age_years": 34})
    hospital.call("lab1", "POST", "/patients/search", 403, json={**found, "full_name": "Sunita Rao", "age_years": 34})


def test_a_donor_has_a_name_and_a_bag_number_is_used_once(hospital):
    donor = {"full_name": "Asha Donor", "age_years": 30, "sex": "female", "blood_group": "O-",
             "weight_kg": 62, "hemoglobin_g_dl": 13.8}
    hospital.call("lab1", "POST", "/blood-bank/donors", 422, json={**donor, "full_name": "12345"})
    first, second = (hospital.call("lab1", "POST", "/blood-bank/donors", 201, json=donor)["id"] for _ in range(2))

    bag = f"BAG-{uuid.uuid4().hex[:8]}"
    unit = {"bag_number": bag, "donor_id": first, "blood_group": "O-", "volume_ml": 350,
            "expiry_date": (datetime.now(UTC).date() + timedelta(days=20)).isoformat(),
            "screening_status": "passed", "component_type": "whole_blood"}
    hospital.call("lab1", "POST", "/blood-bank/units", 201, json=unit)
    client = hospital.as_("lab1")
    again = client.post("/api/v1/blood-bank/units", json={**unit, "donor_id": second},
                        headers={"Idempotency-Key": str(uuid.uuid4())})
    assert again.status_code == 409
    assert again.json()["error"]["message"] == f"Bag number {bag} is already in the stock list"


def test_ward_records_and_prices_leave_an_entry_in_the_audit_trail(hospital):
    """Doses, vitals, allergies, vaccinations, handovers and prices left none (QA 30 Dec 2026)."""
    patient = hospital.patient()
    visit = hospital.visit(patient)
    item = hospital.prescribe(hospital.note(visit)["id"])["items"][0]["id"]
    admission = hospital.admit(patient, visit)
    today = datetime.now(UTC).date()
    who = {"patient_id": str(patient), "admission_id": admission}

    hospital.call("nurse", "POST", "/nursing/vitals", 201, json={**who, "temp_c": "37.2", "pulse_bpm": 82})
    hospital.call("nurse", "POST", "/nursing/medication-administrations", 201, json={
        **who, "prescription_item_id": item, "status": "given", "dose_given": "500 mg"})
    hospital.call("nurse", "POST", "/nursing/intake-output", 201, json={
        "admission_id": admission, "entry_type": "intake_oral", "volume_ml": 200})
    hospital.call("nurse", "POST", "/nursing/handover-notes", 201, json={
        "admission_id": admission, "shift": "morning", "situation": "Stable after surgery",
        "background": "Admitted for observation", "assessment": "Comfortable, no fever",
        "recommendation": "Check vitals every four hours", "handed_over_to": str(hospital.users["nurse2"])})
    hospital.call("doctor", "POST", "/allergies", 201, json={
        "patient_id": str(patient), "allergen_type": "drug", "substance_text": "Penicillin", "severity": "moderate"})
    enrolment = hospital.call("nurse", "POST", "/programs/enrolments", 201, json={
        "patient_id": str(patient), "program_code": "DIABETES_T2",
        "enrolment_date": today.isoformat()})["id"]
    hospital.call("nurse", "POST", f"/programs/enrolments/{enrolment}/visits", 201, json={
        "scheduled_date": today.isoformat(), "completed_date": today.isoformat(),
        "metrics": {"hba1c": 7.2}, "clinical_summary": "Feeling well"})

    entries = _rows("SELECT resource_type, patient_id, new_value FROM audit_logs "
                    "WHERE facility_id = :f AND action = 'create'", f=hospital.id)
    found = {row["resource_type"]: row for row in entries}
    for record in ("vitals", "medication_administration", "intake_output_records", "nursing_handover_notes",
                   "allergies", "program_enrolments", "program_visits"):
        assert found[record]["patient_id"] == patient, record
    assert found["medication_administration"]["new_value"]["dose_given"] == "500 mg"
    # The trail can't be erased, so what was written about the patient stays out of it.
    assert "assessment" not in found["nursing_handover_notes"]["new_value"]
    assert "clinical_summary" not in found["program_visits"]["new_value"]


def test_a_new_price_and_its_withdrawal_are_in_the_audit_trail(hospital):
    price = hospital.call("admin", "POST", "/billing/charge-master", 201, json={
        "charge_code": "QA-SCAN", "description": "Scan", "charge_category": "radiology",
        "unit_price": "250.00", "effective_from": datetime.now(UTC).date().isoformat()})["id"]
    hospital.call("admin", "POST", f"/billing/charge-master/{price}/deactivate", 204)
    entries = _rows("SELECT action, user_id, new_value FROM audit_logs WHERE facility_id = :f "
                    "AND resource_type = 'charge_master' ORDER BY created_at", f=hospital.id)
    assert [row["action"] for row in entries] == ["create", "update"]
    assert entries[0]["new_value"]["unit_price"] == "250.00"
    assert {row["user_id"] for row in entries} == {hospital.users["admin"]}


def test_the_lab_list_can_be_searched(hospital):
    """By patient, number, sample or test; the total counts what was found."""
    for name, test in (("Asha Rao Test", "Serum iron"), ("Kiran Das Test", "Blood 100% sugar")):
        patient = hospital.patient(name)
        order = hospital.call("doctor", "POST", "/orders", 201, json={
            "encounter_id": hospital.note(hospital.visit(patient))["id"], "patient_id": str(patient),
            "created_by": str(hospital.users["doctor"]), "order_type": "lab", "priority": "routine"})["id"]
        hospital.call("doctor", "POST", f"/pathology/order-items?order_id={order}", 201,
                      json={"test_name": test, "sample_type": "blood"})

    def found(term: str) -> list[str]:
        page = hospital.call("lab1", "GET", "/pathology/order-items", params={"search": term})
        assert page["total"] == len(page["items"])
        return sorted(row["test_name"] for row in page["items"])

    assert found("asha") == ["Serum iron"]
    assert found("  sugar ") == ["Blood 100% sugar"]
    assert found("%") == ["Blood 100% sugar"]
    assert found("nobody") == []
    assert len(found("")) == 2
    number = hospital.call("lab1", "GET", "/pathology/order-items", params={"search": "iron"})["items"][0]["accession_number"]
    assert found(number) == ["Serum iron"]
