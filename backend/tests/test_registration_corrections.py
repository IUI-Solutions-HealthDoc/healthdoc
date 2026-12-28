"""Registering and correcting a patient at the front desk (receptionist audit, 26 Dec 2026)."""
from __future__ import annotations

import uuid
from datetime import UTC, date, datetime

import httpx
import pytest
from fastapi import FastAPI
from pydantic import ValidationError
from sqlalchemy import func, select

from app.appointments.models import AppointmentRequest
from app.appointments.router import router as appointments_router
from app.audit.context import AuditActor, set_current_actor
from app.audit.deps import get_current_actor_dependency
from app.audit.models import AuditLog
from app.auth.deps import AuthUser, DbUser, get_current_db_user, get_current_user
from app.common.db import get_db
from app.consent.service import _age_years, list_consent_records_for_patient
from app.opd.models import Visit
from app.opd.router import router as visits_router
from app.patients.models import Patient
from app.patients.router import router as patients_router
from app.patients.schemas import PatientCreate, PatientUpdate

pytestmark = pytest.mark.asyncio


@pytest.fixture
async def desk(db, seed):
    department, _, user = seed
    caller = DbUser(id=user.id, keycloak_sub=user.keycloak_sub, username=user.username,
                    facility_id=department.facility_id, roles=["receptionist"])
    app = FastAPI()
    for router in (patients_router, visits_router, appointments_router):
        app.include_router(router)

    async def session():
        yield db

    app.dependency_overrides[get_db] = session
    app.dependency_overrides[get_current_db_user] = lambda: caller
    # The real one reads users.id with raw SQL, which SQLite answers as text.
    app.dependency_overrides[get_current_actor_dependency] = lambda: set_current_actor(
        AuditActor(user_id=user.id, role="receptionist", ip_address=None, device_id=None))
    app.dependency_overrides[get_current_user] = lambda: AuthUser(sub=user.keycloak_sub, roles=caller.roles)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://test") as client:
        yield client, caller, department


async def _patient(db, caller, **values) -> Patient:
    patient = Patient(**{
        "id": uuid.uuid4(), "uhid": f"T-{uuid.uuid4().hex[:10]}", "full_name": "Asha Devi",
        "sex": "female", "age_years": 40, "identity_path": "demographics_only",
        "facility_id": caller.facility_id, "created_by": caller.id, **values,
    })
    db.add(patient)
    await db.flush()
    return patient


async def _patch(client, patient, body, *, version=None, key=None):
    return await client.patch(f"/patients/{patient.id}", json=body, headers={
        "Idempotency-Key": key or str(uuid.uuid4()),
        "If-Match": str(patient.row_version if version is None else version),
    })


BASE = {"full_name": "Asha Devi", "sex": "female", "age_years": 40}


@pytest.mark.parametrize("extra", [
    {"pincode": "012345"}, {"pincode": "80 01"}, {"pincode": "8000011"},
    {"state_code": "ZZ"}, {"state_code": "Bihar"},
    {"guardian_name": "Ram", "guardian_relationship": "<b>"},
    {"guardian_name": "Ram", "guardian_relationship": "x" * 51},
    {"address_line": "x" * 301}, {"village_town": "x" * 101}, {"district": "x" * 101},
])
async def test_an_address_or_guardian_no_form_would_send_is_refused(extra) -> None:
    with pytest.raises(ValidationError):
        PatientCreate(**BASE, **extra)
    with pytest.raises(ValidationError):
        PatientUpdate(**extra)


async def test_blank_optional_fields_are_empty_and_codes_are_tidied() -> None:
    patient = PatientCreate(**BASE, pincode=" 800001 ", state_code="br", district=" ", address_line="  12 Station Road ")
    assert (patient.pincode, patient.state_code, patient.district, patient.address_line) == (
        "800001", "BR", None, "12 Station Road",
    )


async def test_a_date_of_birth_giving_an_impossible_age_is_refused() -> None:
    with pytest.raises(ValidationError, match="above 130"):
        PatientCreate(full_name="Asha Devi", sex="female", dob=date(1800, 1, 1))


async def test_a_correction_returns_the_whole_record_and_moves_its_version(db, desk) -> None:
    client, caller, _ = desk
    patient = await _patient(db, caller)
    key = str(uuid.uuid4())
    before = patient.row_version
    saved = await _patch(client, patient, {"full_name": "Aasha Devi", "pincode": "800001"}, key=key)
    assert saved.status_code == 200, saved.text
    assert saved.json()["full_name"] == "Aasha Devi"
    assert saved.json()["pincode"] == "800001"
    assert saved.json()["row_version"] == before + 1
    # A retry sent with the version the first attempt read still gets its answer.
    again = await _patch(client, patient, {"full_name": "Aasha Devi", "pincode": "800001"}, key=key, version=before)
    assert again.json() == saved.json()
    changes = await db.scalar(select(func.count()).select_from(AuditLog).where(
        AuditLog.resource_id == patient.id, AuditLog.action == "update"))
    assert changes == 1


async def test_a_correction_needs_a_key_and_the_version_that_was_read(db, desk) -> None:
    client, caller, _ = desk
    patient = await _patient(db, caller)
    url, body = f"/patients/{patient.id}", {"full_name": "Aasha Devi"}
    assert (await client.patch(url, json=body)).status_code == 400
    no_version = await client.patch(url, json=body, headers={"Idempotency-Key": "k1"})
    assert no_version.status_code == 428
    stale = await _patch(client, patient, body, version=patient.row_version + 1)
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "stale_write"
    assert stale.json()["detail"]["current"]["full_name"] == "Asha Devi"


@pytest.mark.parametrize("values, body, code", [
    ({"age_years": 9, "guardian_name": "Ram", "guardian_relationship": "Father"},
     {"guardian_name": None}, "guardian_required"),
    ({}, {"age_years": 9}, "guardian_required"),
    ({}, {"guardian_name": "Ram"}, "guardian_relationship_required"),
])
async def test_a_correction_cannot_leave_a_child_without_a_guardian(db, desk, values, body, code) -> None:
    client, caller, _ = desk
    patient = await _patient(db, caller, **values)
    refused = await _patch(client, patient, body)
    assert refused.status_code == 422
    assert refused.json()["detail"]["code"] == code


async def test_an_old_child_record_without_a_guardian_can_still_be_corrected(db, desk) -> None:
    client, caller, _ = desk
    patient = await _patient(db, caller, age_years=9)
    assert (await _patch(client, patient, {"full_name": "Aasha Devi"})).status_code == 200


async def test_no_visit_or_booking_on_a_deleted_or_merged_chart(db, desk) -> None:
    client, caller, department = desk
    kept = await _patient(db, caller)
    gone = await _patient(db, caller, deleted_at=datetime.now(UTC))
    merged = await _patient(db, caller, status="merged", merged_into_patient_id=kept.id)
    for path, body in (
        ("/visits", {"visit_type": "opd", "department_id": str(department.id)}),
        ("/appointments", {
            "department_id": str(department.id), "appointment_date": "2099-01-05",
            "start_time": "10:00", "duration_minutes": 15, "service_name": "Consultation",
        }),
    ):
        for patient, status in ((gone, 404), (merged, 409)):
            answer = await client.post(
                path, json={"patient_id": str(patient.id), **body},
                headers={"Idempotency-Key": str(uuid.uuid4())},
            )
            assert answer.status_code == status, answer.text
            if status == 409:
                assert answer.json()["detail"]["merged_into_patient_id"] == str(kept.id)
    assert await db.scalar(select(func.count()).select_from(Visit)) == 0


async def test_requests_and_consents_of_a_deleted_patient_are_not_listed(db, desk) -> None:
    client, caller, department = desk
    patient = await _patient(db, caller)
    db.add(AppointmentRequest(
        id=uuid.uuid4(), facility_id=caller.facility_id, patient_id=patient.id,
        department_id=department.id, preferred_date=date(2099, 1, 5), session="morning", status="requested",
        requested_by=caller.id,
    ))
    await db.flush()
    assert len((await client.get("/appointments/requests")).json()) == 1
    patient.deleted_at = datetime.now(UTC)
    await db.flush()
    assert (await client.get("/appointments/requests")).json() == []
    assert await list_consent_records_for_patient(db, patient.id, facility_id=caller.facility_id) == []


async def test_a_birthday_counts_from_the_hospitals_own_midnight() -> None:
    patient = Patient(dob=date(2008, 12, 28))
    assert _age_years(patient, date(2026, 12, 27)) == 17
    assert _age_years(patient, date(2026, 12, 28)) == 18
