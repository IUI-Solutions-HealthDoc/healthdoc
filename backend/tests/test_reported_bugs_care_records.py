"""Nurse, maternal health and care programme bugs reported on 24 to 28 Dec 2026."""

import importlib
import uuid
from datetime import UTC, datetime, timedelta

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import HTTPException
from pydantic import ValidationError

from app.common.patient_scope import facility_today
from app.mch import router as mch
from app.nursing import service as nursing
from app.nursing.schemas import IntakeOutputCreate, VitalsCreate
from app.programs import service as programs
from app.programs.schemas import ProgramEnrolmentCreate, ProgramVisitCreate
from app.users import directory
from app.users.models import User
from tests.mch.test_mch_records import _key, _world
from tests.pg_fixtures import db, engine  # noqa: F401


def _vitals(measured_at):
    return VitalsCreate(patient_id=uuid.uuid4(), encounter_id=uuid.uuid4(), measured_at=measured_at, pulse_bpm=80)


def test_a_vitals_record_needs_a_reading():
    """The nurse's empty form was saved as a row of dashes (found 30 Dec 2026)."""
    with pytest.raises(ValidationError, match="at least one reading"):
        VitalsCreate(patient_id=uuid.uuid4(), admission_id=uuid.uuid4())
    assert VitalsCreate(patient_id=uuid.uuid4(), admission_id=uuid.uuid4(), pain_score=0).pain_score == 0


def test_a_reading_must_say_its_time_zone():
    """`2026-12-24T12:25` was read as UTC and shown as 17:55 in India."""
    with pytest.raises(ValidationError, match="time zone"):
        _vitals("2026-12-24T12:25")
    assert _vitals("2026-12-24T12:25:00+05:30").measured_at == datetime(2026, 12, 24, 6, 55, tzinfo=UTC)


@pytest.mark.parametrize("model, field, extra", [
    (VitalsCreate, "measured_at", {"patient_id": uuid.uuid4(), "encounter_id": uuid.uuid4(), "pulse_bpm": 80}),
    (IntakeOutputCreate, "recorded_at", {"admission_id": uuid.uuid4(), "entry_type": "intake_oral", "volume_ml": 100}),
])
def test_a_reading_cannot_be_from_the_future(model, field, extra):
    later = datetime.now(UTC) + timedelta(hours=1)
    with pytest.raises(ValidationError, match="future"):
        model(**{field: later, **extra})


@pytest.mark.asyncio
async def test_migration_moves_back_only_the_times_that_cannot_be_true(db, monkeypatch):  # noqa: F811
    migration = importlib.import_module("migrations.versions.0118_correct_vitals_time_zone")
    # Temporary tables shadow the real ones, so no stored reading is touched.
    for ddl in (
        "visits (id uuid, facility_id uuid)", "encounters (id uuid, visit_id uuid)",
        "admissions (id uuid, visit_id uuid)",
        "vitals (id uuid, patient_id uuid, encounter_id uuid, admission_id uuid, measured_at timestamptz, created_at timestamptz)",
        "audit_logs (facility_id uuid, action text, resource_type text, resource_id uuid, patient_id uuid, "
        "visit_id uuid, old_value jsonb, new_value jsonb, reason text)",
    ):
        await db.execute(sa.text(f"CREATE TEMP TABLE {ddl} ON COMMIT DROP"))
    facility, visit, admission = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await db.execute(sa.text("INSERT INTO visits VALUES (:v, :f)"), {"v": visit, "f": facility})
    await db.execute(sa.text("INSERT INTO admissions VALUES (:a, :v)"), {"a": admission, "v": visit})
    typed = datetime(2026, 12, 24, 6, 55, tzinfo=UTC)
    offset = timedelta(hours=5, minutes=30)
    before = {
        "late": typed + offset,                    # saved 5 h 30 min late
        "earlier": typed - timedelta(hours=1) + offset,  # typed as an hour ago, still later than its entry
        "right": typed,
        "next_week": typed + timedelta(days=7),    # not this defect; left for a person to look at
    }
    ids = {name: uuid.uuid4() for name in before}
    for name, measured in before.items():
        await db.execute(sa.text("INSERT INTO vitals VALUES (:i, :p, NULL, :a, :m, :c)"),
                         {"i": ids[name], "p": uuid.uuid4(), "a": admission, "m": measured, "c": typed})

    async def times():
        rows = await db.execute(sa.text("SELECT id, measured_at FROM vitals"))
        found = dict(rows.all())
        return {name: found[i] for name, i in ids.items()}

    def run(connection, operation):
        monkeypatch.setattr(migration, "op", Operations(MigrationContext.configure(connection)))
        operation()

    connection = await db.connection()
    await connection.run_sync(run, migration.upgrade)
    assert await times() == {**before, "late": typed, "earlier": typed - timedelta(hours=1)}
    entries = (await db.execute(sa.text(
        "SELECT resource_id, facility_id, visit_id, (old_value->>'measured_at')::timestamptz FROM audit_logs"
    ))).all()
    assert {tuple(e) for e in entries} == {(ids[n], facility, visit, before[n]) for n in ("late", "earlier")}
    await connection.run_sync(run, migration.downgrade)
    assert await times() == before


@pytest.mark.asyncio
async def test_a_shift_is_handed_over_to_a_nurse(db, monkeypatch):  # noqa: F811
    _mother, fid, nurse, not_a_nurse, _other = await _world(db)
    subs = {await db.scalar(sa.select(User.keycloak_sub).where(User.id == nurse.id))}

    async def members(role):
        assert role == "nurse"
        return frozenset(subs)

    monkeypatch.setattr(directory, "realm_role_members", members)
    offered = await nursing.list_handover_candidates(db, facility_id=fid, exclude_user_id=not_a_nurse.id)
    assert [u.id for u in offered] == [nurse.id]
    # A nurse does not hand over to themselves.
    assert await nursing.list_handover_candidates(db, facility_id=fid, exclude_user_id=nurse.id) == []


@pytest.mark.asyncio
async def test_a_closed_pregnancy_says_who_closed_it(db):  # noqa: F811
    mother, _fid, nurse, _admin, _other = await _world(db)
    preg = await mch.register_pregnancy(
        mch.PregnancyCreate(patient_id=mother), current_user=nurse, db=db, idempotency_key=_key())
    assert (preg.closed_at, preg.closed_by_name) == (None, None)
    marked = await mch.flag_risk(
        preg.id, mch.RiskFlag(high_risk=True, reason="Severe anaemia"), current_user=nurse, db=db, idempotency_key=_key())
    assert marked.high_risk_by_name == "Staff"
    assert marked.high_risk_at is not None
    cleared = await mch.flag_risk(
        preg.id, mch.RiskFlag(high_risk=False), current_user=nurse, db=db, idempotency_key=_key())
    assert (cleared.high_risk_at, cleared.high_risk_by_name) == (None, None)
    closed = await mch.end_pregnancy(
        preg.id, mch.PregnancyEnd(reason="Moved to another district"), current_user=nurse, db=db, idempotency_key=_key())
    assert closed.status == "ended"
    assert closed.closed_by_name == "Staff"
    assert closed.closed_at is not None


@pytest.mark.asyncio
async def test_a_programme_visit_names_who_recorded_it(db):  # noqa: F811
    patient, fid, nurse, _admin, _other = await _world(db)
    programme = (await programs.list_care_programs(db))[0]
    today = await facility_today(db, fid)
    enrolment = await programs.enrol_patient(
        db, facility_id=fid, actor_user_id=nurse.id,
        body=ProgramEnrolmentCreate(patient_id=patient, program_code=programme.program_code, enrolment_date=today))
    await programs.record_program_visit(
        db, enrolment_id=enrolment.id, facility_id=fid, actor_user_id=nurse.id,
        body=ProgramVisitCreate(scheduled_date=today, completed_date=today, metrics={"hba1c": 7}))
    timeline = await programs.get_enrolment_timeline(db, enrolment_id=enrolment.id, facility_id=fid)
    assert [v.conducted_by_name for v in timeline.visits if v.completed_date] == ["Staff"]


@pytest.mark.asyncio
async def test_a_programme_visit_needs_a_finding_and_a_date_after_the_enrolment(db):  # noqa: F811
    """A visit of 1 Dec was saved for a patient enrolled on 24 Dec (HOD sheet, bug 20)."""
    patient, fid, nurse, _admin, _other = await _world(db)
    programme = (await programs.list_care_programs(db))[0]
    today = await facility_today(db, fid)
    enrolment = await programs.enrol_patient(
        db, facility_id=fid, actor_user_id=nurse.id,
        body=ProgramEnrolmentCreate(patient_id=patient, program_code=programme.program_code, enrolment_date=today))

    async def record(**fields):
        return await programs.record_program_visit(
            db, enrolment_id=enrolment.id, facility_id=fid, actor_user_id=nurse.id, body=ProgramVisitCreate(**fields))

    yesterday = today - timedelta(days=1)
    with pytest.raises(HTTPException) as early:
        await record(scheduled_date=yesterday, completed_date=yesterday, metrics={"hba1c": 7})
    assert early.value.detail["code"] == "visit_before_enrolment"
    for nothing in ({}, {"metrics": {"hba1c": " "}}, {"clinical_summary": "  "}):
        with pytest.raises(HTTPException) as empty:
            await record(scheduled_date=today, completed_date=today, **nothing)
        assert empty.value.detail["code"] == "visit_empty"
    saved = await record(scheduled_date=today, completed_date=today, clinical_summary="Walks daily, no complaints")
    assert saved.clinical_summary == "Walks daily, no complaints"
