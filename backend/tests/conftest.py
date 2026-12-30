import sqlite3
import uuid
from datetime import date, datetime
from itertools import count

# Python 3.12 deprecates sqlite3's built-in date/datetime adapters and removes
# them in a later release, so every test that binds a date to the SQLite test
# engine emits a DeprecationWarning — and would eventually fail outright.
# Registering them explicitly keeps the stored format identical (ISO-8601, what
# the old default did) while making the choice ours rather than the stdlib's.
sqlite3.register_adapter(date, lambda d: d.isoformat())
sqlite3.register_adapter(datetime, lambda d: d.isoformat())

import pytest
from fastapi.testclient import TestClient
import pytest_asyncio
from sqlalchemy.dialects.postgresql import UUID,JSONB, INET
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.pool import StaticPool

from app.main import app
from app.common.db import Base
from app.audit.models import AuditLog
from app.admissions.models import Admission, Bed, Ward
from app.departments.models import Department, Room
from app.opd.models import Visit
from app.patients.models import Patient
from app.users.models import Facility, User
from app.integrations.abdm.fhir.models import FhirBundleTransaction
from tests.business_day import business_today
from app.outbox.models import OutboxEvent
from app.queue import service
from app.queue.models import Roster
from sqlalchemy import ARRAY, Column, Table, event

_test_chain_seq_counter = count(1)
 
 
@event.listens_for(AuditLog, "before_insert")
def _assign_test_chain_seq(mapper, connection, target):
    if target.chain_seq is None:
        target.chain_seq = next(_test_chain_seq_counter)

@pytest.fixture
def client() -> TestClient:
    return TestClient(app)

@pytest.fixture(autouse=True)
def fake_redis(monkeypatch):
    """Replace Redis publish_event with a no-op during tests."""
    async def fake_publish(channel, event_type, payload):
        # You can collect calls here if you want to assert later
        return True

    # Patch the publish_event function used in your queue service
    monkeypatch.setattr("app.queue.service.publish_event", fake_publish, raising=False)
    monkeypatch.setattr("app.queue.router.publish_event", fake_publish, raising=False)

class _EveryoneIsADoctor(frozenset):
    """Tests build staff without Keycloak. Unless a test says otherwise, treat
    every subject as holding the doctor role (app.users.directory)."""

    def __contains__(self, item) -> bool:  # noqa: D401
        return True


@pytest.fixture(autouse=True)
def fake_role_directory(monkeypatch):
    async def everyone():
        return _EveryoneIsADoctor()

    monkeypatch.setattr("app.users.directory.doctor_subs", everyone)
    monkeypatch.setattr("app.users.directory.stock_approver_subs", everyone)
    monkeypatch.setattr("app.users.directory.controlled_drug_witness_subs", everyone)


@pytest.fixture
def outbox_on(monkeypatch):
    """Outbox events are off by default since 30 Dec 2026. Without this, a test
    that looks for an event finds none, and one that looks for none proves nothing."""
    from app.common.config import get_settings

    monkeypatch.setattr(get_settings(), "outbox_events_enabled", True)


@pytest.fixture(autouse=True)
def fake_business_date(monkeypatch):
    """The facility's date in its own timezone, as production computes it."""
    from sqlalchemy import select

    from fastapi import HTTPException

    async def fake_get_business_date(db, facility_id):
        timezone = await db.scalar(select(Facility.timezone).where(Facility.id == facility_id))
        if timezone is None:
            raise HTTPException(404, "Facility not found")
        return business_today(timezone)
 
    monkeypatch.setattr("app.queue.service.get_business_date", fake_get_business_date)


def _ensure_stub_tables_exist() -> None:
    referenced_tables: set[str] = set()
    for table in Base.metadata.tables.values():
        for fk in table.foreign_keys:
            referenced_tables.add(fk.target_fullname.split(".")[0])
 
    missing = referenced_tables - set(Base.metadata.tables.keys())
    for table_name in missing:
        Table(
            table_name, Base.metadata,
            Column("id", UUID(as_uuid=True), primary_key=True),
            extend_existing=True,
        )
        
@compiles(UUID, "sqlite")
def _compile_uuid_sqlite(type_, compiler, **kw):
    """Text affinity for UUID columns.

    A column declared "UUID" gets SQLite's NUMERIC affinity, so a random id
    whose hex reads as a number (digits and one "e", like 123...890e1) is
    stored as REAL and cannot be read back as a UUID. That failed a CI run on
    #635 in an unrelated test; CHAR(32) keeps every id as the text it was.
    """
    return "CHAR(32)"


@compiles(JSONB, "sqlite")
def _compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"

@compiles(INET, "sqlite")
def _compile_inet_sqlite(type_, compiler, **kw):
    return "TEXT"


@compiles(ARRAY, "sqlite")
def _compile_array_sqlite(type_, compiler, **kw):
    """`Base.metadata.create_all` here materialises EVERY model in the app, not
    just the queue module's — so a Postgres-only type anywhere in the project
    breaks these tests. `consent_records.scope` (ARRAY(Text), migration 0004)
    did exactly that the moment 0004 merged.

    TEXT is only good enough to make the DDL render; nothing here reads or
    writes that column. If a test ever needs real array semantics it belongs on
    Postgres, like tests/consent and tests/audit already are.
    """
    return "TEXT"
 
@pytest_asyncio.fixture
async def db():
    """A fresh, empty, in-memory database — created and destroyed once per
    test. Has no connection to your real Postgres DB."""

    _ensure_stub_tables_exist()

    engine = create_async_engine(
        "sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False},
    )
    @event.listens_for(engine.sync_engine, "connect")
    def _register_pg_functions(dbapi_connection, connection_record):
        dbapi_connection.create_function("uuid_generate_v4", 0, lambda: str(uuid.uuid4()))
        # break_glass_grants (0004) has CHECK (char_length(justification) >= 20).
        # SQLite spells it length(). Same reason as the type shims above: this
        # conftest creates every table in the app, so one module's Postgres-ism
        # breaks another module's tests.
        dbapi_connection.create_function("char_length", 1, lambda s: len(s) if s else 0)
        _outbox_seq_counter = count(1)
        dbapi_connection.create_function("nextval", 1, lambda seq_name: next(_outbox_seq_counter))

        _seq_counters: dict[str, int] = {}

        def _nextval(seq_name):
            _seq_counters[seq_name] = _seq_counters.get(seq_name, 0) + 1
            return _seq_counters[seq_name]

        dbapi_connection.create_function("nextval", 1, _nextval)

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
 
    Session = async_sessionmaker(engine, expire_on_commit=False)
    async with Session() as session:
        yield session
 
    await engine.dispose()
 
 
@pytest_asyncio.fixture
async def seed(db):
    """One facility, one department, one room, one doctor user."""
    facility = Facility(id=uuid.uuid4(), code="TST01", name="Test Facility", state_code="TS")
    dept = Department(id=uuid.uuid4(), code="TST", name="Test Dept", facility_id=facility.id)
    room = Room(id=uuid.uuid4(), department_id=dept.id, room_number="1")
    doctor = User(
        id=uuid.uuid4(),
        keycloak_sub=f"test-sub-{uuid.uuid4()}",
        username=f"testdoc{uuid.uuid4().hex[:6]}",
        full_name="Dr. Test",
        facility_id=facility.id,
    )
    db.add_all([facility, dept, room, doctor])
    await db.flush()
    return dept, room, doctor
 
 
@pytest_asyncio.fixture
async def opd_visit(db, seed):
    """Factory for a real visit at the seeded facility.

    `create_token` now loads the visit to check its type and its facility, so a
    fabricated uuid is no longer a stand-in for one. That is the point: the
    endpoint used to accept ANY visit id — including another facility's — and
    could not tell an outpatient from an admission.
    """
    dept, _room, doctor = seed
    counter = count(1)

    async def make(visit_type: str = "opd", facility_id: uuid.UUID | None = None):
        target_facility = facility_id or dept.facility_id
        suffix = uuid.uuid4().hex[:10]
        patient = Patient(
            id=uuid.uuid4(),
            uhid=f"UH{suffix}",
            full_name="Queue Test Patient",
            sex="unknown",
            age_years=30,
            identity_path="demographics_only",
            facility_id=target_facility,
            created_by=doctor.id,
        )
        visit = Visit(
            id=uuid.uuid4(),
            visit_number=f"QV-{next(counter):03d}-{suffix}",
            patient_id=patient.id,
            facility_id=target_facility,
            department_id=dept.id if target_facility == dept.facility_id else None,
            visit_type=visit_type,
            visit_date=datetime.now(),
            created_by=doctor.id,
        )
        db.add_all([patient, visit])
        await db.flush()
        return visit

    return make


@pytest_asyncio.fixture
async def nursing_seed(db, seed, opd_visit):
    """One admitted inpatient, plus a second nurse to hand over to.

    Every ward screen is keyed on an admission, and a handover needs somebody
    on the other end of it — a fixture with one nurse can only ever exercise
    the refusal.
    """
    dept, _room, doctor = seed
    visit = await opd_visit(visit_type="ipd")

    ward = Ward(id=uuid.uuid4(), name="Test Ward", facility_id=dept.facility_id)
    bed = Bed(id=uuid.uuid4(), ward_id=ward.id, bed_number="T-01", status="occupied")
    nurses = []
    for label in ("giving", "receiving"):
        nurses.append(
            User(
                id=uuid.uuid4(),
                keycloak_sub=f"nurse-{label}-{uuid.uuid4()}",
                username=f"nurse{label}{uuid.uuid4().hex[:6]}",
                full_name=f"Nurse {label.title()}",
                facility_id=dept.facility_id,
                is_active=True,
            )
        )
    db.add_all([ward, bed, *nurses])
    await db.flush()

    admission = Admission(
        id=uuid.uuid4(),
        visit_id=visit.id,
        patient_id=visit.patient_id,
        ward_id=ward.id,
        bed_id=bed.id,
        admitted_at=datetime.now(),
        status="admitted",
        created_by=doctor.id,
    )
    db.add(admission)
    await db.flush()

    return {
        "facility_id": dept.facility_id,
        "ward_id": ward.id,
        "bed_id": bed.id,
        "visit_id": visit.id,
        "patient_id": visit.patient_id,
        "admission_id": admission.id,
        "nurse_id": nurses[0].id,
        "other_nurse_id": nurses[1].id,
    }


@pytest_asyncio.fixture
async def roster_on_duty(db):
    """Factory for an available roster row.

    create_queue refuses a doctor who is not rostered in that department on
    that day, so every queue a test opens needs one first.
    """
    async def make(department_id, staff_user_id, roster_date=None, shift="morning"):
        entry = Roster(
            id=uuid.uuid4(),
            staff_user_id=staff_user_id,
            department_id=department_id,
            shift=shift,
            roster_date=roster_date or business_today(),
            is_available=True,
        )
        db.add(entry)
        await db.flush()
        return entry

    return make


@pytest_asyncio.fixture
async def queue(db, seed, roster_on_duty):
    dept, room, doctor = seed
    await roster_on_duty(dept.id, doctor.id)
    q = await service.create_queue(
        db,
        department_id=dept.id,
        doctor_user_id=doctor.id,
        room_id=room.id,
        display_label="Test Queue",
        service_date=business_today(),
        caller_facility_id=dept.facility_id,
    )
    return q
 
