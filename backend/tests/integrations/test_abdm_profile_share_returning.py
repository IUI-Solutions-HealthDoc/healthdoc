"""SHARE_PATIENT_PROFILE_701 and 702: one person, one chart, one queue entry per counter.

Synthetic people and a mocked gateway. The last test uses two real PostgreSQL
connections, because the rule it checks is about two shares arriving at once.
"""
import asyncio
import os
import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.audit.models import AuditLog
from app.integrations.abdm import external_router, profile_share
from app.integrations.abdm.contracts_v3 import ProfileShareCallback
from app.integrations.abdm.models import ScanShareTicket
from app.patients.models import Patient
from app.users.models import Facility, User
from tests.integrations.test_abdm_document_exports import documents as documents_fixture
from tests.integrations.test_abdm_hip_link_operations import link_case as link_case_fixture
from tests.integrations.test_abdm_mediated_link_safety import callback
from tests.integrations.test_abdm_mediated_link_safety import mediated_case as mediated_fixture

documents, link_case, mediated_case = documents_fixture, link_case_fixture, mediated_fixture
ABHA = "91-1234-5678-9012"


@pytest_asyncio.fixture
async def known(db, mediated_case):
    """A registered patient with an ABHA number and address."""
    patient, _, _ = mediated_case
    patient.full_name, patient.sex = "Asha Rao", "female"
    patient.dob, patient.age_years = date(1990, 4, 2), None
    patient.abha_number = ABHA.replace("-", "")
    await db.flush()
    return patient


def share(abha_address, *, context="1", **profile):
    person = {
        "abhaAddress": abha_address, "abhaNumber": ABHA, "name": "Asha Rao", "gender": "F",
        "dayOfBirth": "2", "monthOfBirth": "4", "yearOfBirth": "1990", "phoneNumber": "9876543210",
        **profile,
    }
    return ProfileShareCallback.model_validate(
        {"metaData": {"context": context}, "profile": {"patient": person}})


async def send(db, payload):
    await external_router.profile_share(payload, callback(), db)
    await db.flush()


async def tickets(db):
    return (await db.execute(select(ScanShareTicket).order_by(ScanShareTicket.created_at))).scalars().all()


async def patients(db):
    return await db.scalar(select(func.count(Patient.id)))


async def test_a_new_person_is_registered_from_the_share_with_nothing_typed(db, known):
    before = await patients(db)
    await send(db, share(
        "ravi.new@sbx", abhaNumber="91-9999-8888-7777", name="Ravi Iyer", gender="M", phoneNumber="9123456780",
        address={"line": "12 Lake Road", "district": "Pune", "state": "MAHARASHTRA", "pinCode": "411015"}))
    assert await patients(db) == before + 1
    created = (await db.execute(select(Patient).where(Patient.abha_address == "ravi.new@sbx"))).scalar_one()
    assert (created.full_name, created.sex, created.dob) == ("Ravi Iyer", "male", date(1990, 4, 2))
    assert (created.mobile, created.abha_number) == ("+919123456780", "91999988887777")
    assert (created.address_line, created.district, created.state_code, created.pincode) == (
        "12 Lake Road", "Pune", "MH", "411015")
    row = (await db.execute(select(AuditLog).where(AuditLog.resource_id == created.id))).scalar_one()
    assert row.action == "create" and "Ravi" not in str(row.new_value)


async def test_the_token_is_valid_for_sixty_minutes(db, known):
    await send(db, share(known.abha_address))
    (ticket,) = await tickets(db)
    assert profile_share.seconds_left(ticket) == 3600


async def test_a_different_address_updates_the_same_chart(db, known):
    before, uhid = await patients(db), known.uhid
    await send(db, share("asha.second@sbx"))
    await db.refresh(known)
    assert await patients(db) == before
    assert (known.uhid, known.abha_address) == (uhid, "asha.second@sbx")
    row = (await db.execute(select(AuditLog).where(
        AuditLog.resource_type == "patients", AuditLog.action == "update",
        AuditLog.resource_id == known.id).order_by(AuditLog.created_at.desc()))).scalars().first()
    assert row.new_value == {"abha_bound_via": "scan_and_share", "matched_by": "abha_number",
                             "abha_address_replaced": True, "abha_number_recorded": False}


async def test_someone_registered_without_an_abha_is_recognised(db, known):
    known.abha_number = known.abha_address = known.abha_linked_at = None
    await db.flush()
    before = await patients(db)
    await send(db, share("asha.first@sbx"))
    await db.refresh(known)
    assert await patients(db) == before
    assert (known.abha_address, known.abha_number) == ("asha.first@sbx", "91123456789012")
    assert known.abha_linked_at is not None


@pytest.mark.parametrize("change", [
    {"name": "Meena Rao"}, {"gender": "M"}, {"yearOfBirth": "1962"}, {"phoneNumber": "9000000001"},
    {"phoneNumber": None},
])
async def test_a_relative_on_the_same_phone_is_a_new_patient(db, known, change):
    known.abha_number = known.abha_address = None
    await db.flush()
    before = await patients(db)
    await send(db, share("someone.else@sbx", **change))
    await db.refresh(known)
    assert await patients(db) == before + 1
    assert known.abha_address is None


async def test_a_chart_holding_another_abha_number_is_not_taken_over(db, known):
    known.abha_number, known.abha_address = "91000000000001", None
    await db.flush()
    before = await patients(db)
    await send(db, share("asha.other@sbx"))
    await db.refresh(known)
    assert await patients(db) == before + 1
    assert known.abha_address is None and known.abha_number == "91000000000001"


async def test_an_address_held_by_a_removed_chart_is_a_conflict_not_a_crash(db, known):
    db.add(Patient(id=uuid.uuid4(), uhid="IN-TS-X-2026-000009-1", full_name="Removed", sex="female", age_years=30,
                   identity_path="demographics_only", facility_id=known.facility_id,
                   created_by=known.created_by, abha_address="asha.old@sbx", deleted_at=datetime.now(UTC)))
    await db.flush()
    with pytest.raises(HTTPException) as caught:
        await send(db, share("asha.old@sbx"))
    assert caught.value.status_code == 409 and caught.value.detail["code"] == "abha_identity_conflict"


async def test_scanning_the_same_counter_again_keeps_the_queue_entry(db, known):
    await send(db, share(known.abha_address))
    (first,) = await tickets(db)
    token = first.token_number
    first.expires_at = datetime.now(UTC) + timedelta(minutes=5)
    await send(db, share(known.abha_address))
    (again,) = await tickets(db)
    assert again.id == first.id and again.token_number == token
    assert profile_share.seconds_left(again) == 3600, "the token just issued must last the hour it promises"


async def test_a_scan_after_check_in_does_not_queue_the_patient_twice(db, known):
    await send(db, share(known.abha_address))
    (first,) = await tickets(db)
    first.status, first.counter = "checked_in", "Desk A"
    expires = first.expires_at
    await send(db, share(known.abha_address))
    (again,) = await tickets(db)
    assert (again.status, again.counter, again.expires_at) == ("checked_in", "Desk A", expires)


async def test_another_counter_opens_a_new_entry_with_a_new_token(db, known):
    await send(db, share(known.abha_address, context="1"))
    await send(db, share(known.abha_address, context="7"))
    one, seven = await tickets(db)
    assert one.patient_id == seven.patient_id == known.id
    assert (one.token_number, seven.token_number) == ("1", "2")
    assert (one.profile_data["context"], seven.profile_data["context"]) == ("1", "7")


async def test_an_expired_entry_is_not_reused(db, known):
    await send(db, share(known.abha_address))
    (first,) = await tickets(db)
    first.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    await send(db, share(known.abha_address))
    assert [t.token_number for t in await tickets(db)] == ["1", "2"]


async def test_token_numbers_start_again_each_day(db, known):
    await send(db, share(known.abha_address))
    (first,) = await tickets(db)
    first.created_at = datetime.now(UTC) - timedelta(days=1)
    first.expires_at = first.created_at + timedelta(hours=1)
    await send(db, share(known.abha_address))
    assert {t.token_number for t in await tickets(db)} == {"1"}


@pytest.mark.parametrize("date_parts", [{"monthOfBirth": "13"}, {"dayOfBirth": "31", "monthOfBirth": "2"}])
async def test_an_impossible_birth_date_is_refused(db, known, date_parts):
    with pytest.raises(HTTPException) as caught:
        await send(db, share("new.person@sbx", abhaNumber=None, **date_parts))
    assert caught.value.status_code == 422


async def test_two_shares_at_once_open_one_entry():
    url = os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires explicit TEST_DATABASE_URL; never falls back to a real database")
    engine = create_async_engine(url)
    assert "test" in (engine.url.database or "").lower(), "Use a dedicated test database"
    Session = async_sessionmaker(engine, expire_on_commit=False)
    facility_id, user_id, patient_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    async with Session.begin() as db:
        db.add(Facility(id=facility_id, code="PS" + uuid.uuid4().hex[:8], name="Synthetic share", state_code="TS"))
        await db.flush()
        db.add(User(id=user_id, keycloak_sub=f"synthetic-{user_id}", username=f"synthetic-{user_id}",
                    full_name="Synthetic", facility_id=facility_id))
        await db.flush()
        db.add(Patient(id=patient_id, uhid=f"PS-{patient_id.hex[:12]}", full_name="Synthetic Share", sex="unknown",
                       age_years=30, identity_path="demographics_only", facility_id=facility_id, created_by=user_id))

    async def arrive(context):
        async with Session.begin() as db:
            await profile_share.lock_facility_shares(db, facility_id)
            patient = await db.get(Patient, patient_id)
            ticket = await profile_share.queue_entry(
                db, patient=patient, abha_address="synthetic@sbx", context=context, profile={})
            await asyncio.sleep(0.05)
            return ticket.id, ticket.token_number

    try:
        same = await asyncio.wait_for(asyncio.gather(*(arrive("1") for _ in range(4))), 10)
        assert len(set(same)) == 1
        different = await asyncio.wait_for(asyncio.gather(*(arrive(c) for c in "2345")), 10)
        assert sorted(number for _, number in different) == ["2", "3", "4", "5"]
    finally:
        async with Session.begin() as db:
            await db.execute(delete(ScanShareTicket).where(ScanShareTicket.facility_id == facility_id))
        await engine.dispose()
