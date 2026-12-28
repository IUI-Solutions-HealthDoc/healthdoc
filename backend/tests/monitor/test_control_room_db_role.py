"""The control-room server's database role is enough, and no more.

infra/control-room/db-role.sql is what the separate control-room host connects
as. A grant missing there shows up in production as a board that never loads,
so every control-room test in test_control_room.py is rerun here with the
officer endpoints executing as that role. Seeding and the 15-minute capture
still run as the owner: both happen on the hospital server.

The other half is the point of a separate server: the role must not be able to
read patients or change clinical data.
"""

import inspect
from pathlib import Path

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import DBAPIError

from app.audit import session_router
from app.monitor import router as monitor_router
from app.monitor import service
from tests.monitor import test_control_room as suite

pytestmark = pytest.mark.asyncio

ROLE = "healthdoc_control_room"
ROLE_SQL = Path(__file__).resolve().parents[3] / "infra" / "control-room" / "db-role.sql"

# Only the cases that take nothing but a session: the others patch Keycloak for
# the superadmin's officer management, which runs on the hospital server.
CASES = sorted(
    name for name, fn in vars(suite).items()
    if name.startswith("test_") and list(inspect.signature(fn).parameters) == ["db"]
)

# What the control-room host runs: its routes, nothing that writes snapshots.
AS_CONTROL_ROOM = [
    (monitor_router, "get_board"),
    (monitor_router, "get_facility_detail"),
    (monitor_router, "get_disease_trends"),
    (monitor_router, "get_facility_activity"),
    (session_router, "record_login"),
]


async def _create_role(db) -> None:
    # The file is several statements and a DO block: run it through asyncpg's
    # simple protocol, inside the test's transaction so it rolls back.
    raw = await (await db.connection()).get_raw_connection()
    await raw.driver_connection.execute(ROLE_SQL.read_text())


def _as_role(db, original):
    async def wrapped(*args, **kwargs):
        await db.execute(sa.text(f"SET ROLE {ROLE}"))
        result = await original(*args, **kwargs)
        await db.flush()  # audit rows and snapshots are written as the role too
        await db.execute(sa.text("RESET ROLE"))
        return result
    return wrapped


@pytest.mark.parametrize("case", CASES)
async def test_the_control_room_runs_as_its_own_role(db, monkeypatch, case):
    await _create_role(db)
    monkeypatch.setattr(service, "utcnow", lambda: suite.NOW)
    for module, name in AS_CONTROL_ROOM:
        monkeypatch.setattr(module, name, _as_role(db, getattr(module, name)))
    await getattr(suite, case)(db)


async def test_every_control_room_case_is_covered():
    # A rename that drops the capture case would leave this file checking nothing.
    assert "test_capture_counts_from_the_source_tables" in CASES
    assert "test_the_trail_shows_who_did_what_with_patients_masked_and_audited" in CASES
    assert len(CASES) >= 15


@pytest.mark.parametrize("statement", [
    "SELECT full_name FROM patients LIMIT 1",
    "SELECT abha_number FROM patients LIMIT 1",
    "SELECT mobile FROM users LIMIT 1",
    "DELETE FROM facility_pulse WHERE false",
    "SELECT 1 FROM consent_records LIMIT 1",
    "SELECT 1 FROM lab_results LIMIT 0 FOR UPDATE",
    "UPDATE visits SET status = status WHERE false",
    "DELETE FROM admissions WHERE false",
    "INSERT INTO monitor_scopes (id, keycloak_sub, username, state_code, granted_by_sub) "
    "VALUES (gen_random_uuid(), 'x', 'x', 'BR', 'x')",
    "UPDATE audit_logs SET reason = reason WHERE false",
    "SELECT new_value FROM audit_logs LIMIT 1",
])
async def test_the_role_cannot_read_patients_or_change_clinical_data(db, statement):
    await _create_role(db)
    await db.execute(sa.text(f"SET ROLE {ROLE}"))
    savepoint = await db.begin_nested()
    with pytest.raises(DBAPIError) as refused:
        await db.execute(sa.text(statement))
    await savepoint.rollback()
    assert "permission denied" in str(refused.value.orig).lower()


async def test_the_role_has_no_login_until_one_is_given(db):
    await _create_role(db)
    can_login = (await db.execute(
        sa.text("SELECT rolcanlogin FROM pg_roles WHERE rolname = :r"), {"r": ROLE}
    )).scalar_one()
    assert can_login is False


async def test_running_the_file_twice_is_safe(db):
    await _create_role(db)
    await _create_role(db)
    roles = (await db.execute(sa.text("SELECT count(*) FROM pg_roles WHERE rolname = :r"), {"r": ROLE})).scalar_one()
    assert roles == 1


async def test_the_new_tabs_run_as_the_role_with_patients_masked(db):
    """Patient records, diagnostics and services (1 Dec 2026) on the separate
    control-room server: the reads work under the role, and patients appear as
    masked references because the role has no grant on patients."""
    import uuid
    from datetime import UTC, datetime, timedelta

    from app.monitor import operations, records
    from app.opd.models import Encounter, Visit
    from app.patients.models import Patient
    from app.users.models import Facility, User

    facility = Facility(id=uuid.uuid4(), code=f"R{uuid.uuid4().hex[:5]}", name="Role Test", state_code="UP")
    doctor = User(id=uuid.uuid4(), keycloak_sub=str(uuid.uuid4()), username=f"r{uuid.uuid4().hex[:6]}",
                  full_name="Dr. Role", facility_id=facility.id, is_active=True)
    db.add_all([facility, doctor])
    await db.flush()
    patient = Patient(id=uuid.uuid4(), facility_id=facility.id, full_name="Hidden Name", sex="male", age_years=40,
                      uhid=f"IN-R-{uuid.uuid4().hex[:8]}", identity_path="demographics_only", created_by=doctor.id)
    now = datetime.now(UTC) - timedelta(minutes=5)
    visit = Visit(id=uuid.uuid4(), facility_id=facility.id, patient_id=patient.id, visit_number=f"V{uuid.uuid4().hex[:8]}",
                  visit_type="opd", visit_date=now, created_by=doctor.id)
    db.add(patient)
    await db.flush()
    db.add(visit)
    await db.flush()
    db.add(Encounter(id=uuid.uuid4(), visit_id=visit.id, facility_id=facility.id, provider_user_id=doctor.id,
                     started_at=now, created_by=doctor.id))
    await db.flush()
    today = now.astimezone(service.IST).date()

    assert await records.can_read_patient_names(db) is True
    await _create_role(db)
    await db.execute(sa.text(f"SET ROLE {ROLE}"))
    out = await records.patient_records(db, facility.id, day_from=today, day_to=today)
    await records.diagnostics(db, {facility.id: facility.name}, day_from=today, day_to=today)
    await records.services(db, facility.id, today=today, now=datetime.now(UTC))
    # Attendance also reads orders, prescriptions, admissions, operations and scan reports.
    area = [service.Area(state_code="UP", district=None)]
    attendance = await operations.operations(db, area, today=today, days=7, facility_id=facility.id)
    await db.execute(sa.text("RESET ROLE"))
    assert [d["name"] for d in attendance.doctors] == ["Dr. Role"]
    [row] = out["records"]
    assert out["named"] is False
    assert row["patient_name"].startswith("P-") and row["patient_uhid"] is None
    # Bug 4 regression: raw patient_id / visit_id UUIDs and visit_number never leak in masked mode.
    assert row["patient_id"] is None
    assert row["visit_number"] is None
    assert str(row["visit_id"]).startswith("V-")
    assert str(patient.id) not in str(row)
    assert str(visit.id) not in str(row)
    assert visit.visit_number not in str(row)
    assert out["summary"]["patients"] == 1
    assert row["doctors"] == ["Dr. Role"]
