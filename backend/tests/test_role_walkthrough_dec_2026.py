"""Old rows and platform records behind the December 2026 role walkthrough.

What each role does over HTTP is in tests/integration/test_role_walkthrough.py.
"""
import importlib
import uuid
from datetime import UTC, datetime

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from starlette.requests import Request

from app.audit.context import get_current_actor
from app.audit.deps import record_platform_actor
from app.auth.deps import AuthUser
from app.nursing.schemas import MedicationAdministrationCreate
from app.pathology.result_rows import result_rows
from app.pathology.test_codes import derive_test_code
from app.platform.router import router as platform_router
from app.users.models import Facility, User
from tests.pg_fixtures import db, engine  # noqa: F401


async def _run(db, monkeypatch, migration, operation):  # noqa: F811
    def work(connection):
        monkeypatch.setattr(migration, "op", Operations(MigrationContext.configure(connection)))
        operation()

    await (await db.connection()).run_sync(work)


async def _temporary(db, *tables):  # noqa: F811
    """Temporary tables shadow the real ones, so no stored record is touched."""
    for ddl in tables:
        await db.execute(sa.text(f"CREATE TEMP TABLE {ddl} ON COMMIT DROP"))


@pytest.mark.asyncio
async def test_orders_with_every_result_released_are_closed_and_the_rest_stay_open(db, monkeypatch):  # noqa: F811
    migration = importlib.import_module("migrations.versions.0125_close_finished_orders")
    await _temporary(
        db,
        "orders (id uuid, status text, accepted_at timestamptz, completed_at timestamptz, completed_by uuid)",
        "lab_order_items (id uuid, order_id uuid, status text)",
        "lab_results (lab_order_item_id uuid, is_current boolean, updated_at timestamptz, created_by uuid)",
        "radiology_order_items (id uuid, order_id uuid, status text)",
        "radiology_reports (radiology_order_item_id uuid, is_current boolean, created_at timestamptz, created_by uuid)",
    )
    first, last = datetime(2026, 12, 1, 9, tzinfo=UTC), datetime(2026, 12, 1, 11, tzinfo=UTC)
    earlier, later = uuid.uuid4(), uuid.uuid4()
    #: order: (its status, accepted, kind, [(item status, released at, by)], expected status)
    cases = {
        "lab_done": ("placed", None, "lab", [("released", first, earlier), ("released", last, later)], "completed"),
        "scan_done": ("accepted", first, "radiology", [("released", last, later)], "completed"),
        "one_cancelled": ("placed", None, "lab", [("released", last, later), ("cancelled", None, None)], "completed"),
        "half_done": ("placed", None, "lab", [("released", last, later), ("collected", None, None)], "placed"),
        "all_cancelled": ("placed", None, "lab", [("cancelled", None, None)], "placed"),
        "cancelled_order": ("cancelled", None, "lab", [("released", last, later)], "cancelled"),
        "no_items": ("placed", None, "lab", [], "placed"),
    }
    ids = {name: uuid.uuid4() for name in cases}
    for name, (status, accepted, kind, items, _expected) in cases.items():
        await db.execute(sa.text("INSERT INTO orders VALUES (:i, :s, :a, NULL, NULL)"),
                         {"i": ids[name], "s": status, "a": accepted})
        results, link, moment = (
            ("lab_results", "lab_order_item_id", "updated_at") if kind == "lab"
            else ("radiology_reports", "radiology_order_item_id", "created_at"))
        for item_status, released_at, by in items:
            item = uuid.uuid4()
            await db.execute(sa.text(f"INSERT INTO {kind}_order_items VALUES (:i, :o, :s)"),
                             {"i": item, "o": ids[name], "s": item_status})
            if released_at:
                await db.execute(sa.text(
                    f"INSERT INTO {results} ({link}, is_current, {moment}, created_by) VALUES (:i, true, :t, :b)"),
                    {"i": item, "t": released_at, "b": by})

    async def orders():
        rows = {row.id: row for row in await db.execute(sa.text("SELECT * FROM orders"))}
        return {name: rows[i] for name, i in ids.items()}

    await _run(db, monkeypatch, migration, migration.upgrade)
    after = await orders()
    assert {name: row.status for name, row in after.items()} == {name: case[4] for name, case in cases.items()}
    # The time and the person of the last released result.
    assert (after["lab_done"].completed_at, after["lab_done"].completed_by) == (last, later)
    assert after["half_done"].completed_at is None

    await _run(db, monkeypatch, migration, migration.downgrade)
    assert {name: row.status for name, row in (await orders()).items()} == {
        name: case[0] for name, case in cases.items()}


@pytest.mark.asyncio
async def test_going_back_a_version_keeps_a_withdrawn_dose_and_its_reason(db, monkeypatch):  # noqa: F811
    migration = importlib.import_module("migrations.versions.0126_dose_entered_in_error")
    await _temporary(
        db,
        "medication_administration (id uuid, status text, reason text, correction_of_id uuid, "
        f"CONSTRAINT {migration.STATUS} CHECK (status IN ('given', 'held', 'refused')))",
    )
    insert = sa.text("INSERT INTO medication_administration VALUES (:i, :s, :r, :c)")
    dose, withdrawal = uuid.uuid4(), uuid.uuid4()
    await db.execute(insert, {"i": dose, "s": "given", "r": None, "c": None})
    await _run(db, monkeypatch, migration, migration.upgrade)
    await db.execute(insert, {"i": withdrawal, "s": "entered_in_error", "r": "Wrong patient", "c": dose})
    with pytest.raises(sa.exc.IntegrityError):
        async with db.begin_nested():
            await db.execute(insert, {"i": uuid.uuid4(), "s": "entered_in_error", "r": "No link", "c": None})

    await _run(db, monkeypatch, migration, migration.downgrade)
    rows = (await db.execute(sa.text("SELECT id, status, reason FROM medication_administration"))).all()
    assert {tuple(row) for row in rows} == {
        (dose, "given", None), (withdrawal, "held", "Entered by mistake: Wrong patient")}


def _dose(**fields):
    return MedicationAdministrationCreate(
        prescription_item_id=uuid.uuid4(), admission_id=uuid.uuid4(), patient_id=uuid.uuid4(), **fields)


def test_one_explanation_is_enough_for_a_dose_recorded_by_mistake():
    with pytest.raises(ValueError, match="Only a correction"):
        _dose(status="entered_in_error", reason="Saved twice")
    taken_back = _dose(status="entered_in_error", correction_of_id=uuid.uuid4(), is_correction=True,
                       correction_reason="Saved twice by mistake")
    assert taken_back.reason == "Saved twice by mistake"


@pytest.mark.parametrize("name, code", [
    ("Complete Blood Count", "CBC"), (" kidney function test ", "RFT"),
    ("Fasting blood sugar", "FASTING_BLOOD_SUGAR"), ("एचबी", "LAB_OTHER"), ("  ", None), (None, None),
])
def test_a_typed_test_name_gets_one_stable_code(name, code):
    assert derive_test_code(name) == code


def test_a_long_test_name_still_fits_the_code_columns():
    assert len(derive_test_code("Anti nuclear antibody by immunofluorescence with titre")) <= 30


def test_a_result_prints_what_was_measured_and_never_a_made_up_normal():
    assert result_rows({"_analytes": {"HGB": {
        "analyte_name": "Hemoglobin", "value": 7.0, "unit": "g/dL", "flag": "critical_low",
        "reference_low": 12, "reference_high": 15.5}}}) == [{
            "name": "Hemoglobin", "value": "7", "unit": "g/dL", "reference_range": "12 – 15.5",
            "flag": "critical_low"}]
    assert result_rows({"Platelets": 1250000.0, "Growth": None}) == [
        {"name": "Platelets", "value": "1250000", "unit": None, "reference_range": None, "flag": None},
        {"name": "Growth", "value": None, "unit": None, "reference_range": None, "flag": None}]
    assert result_rows(None) == []
    # High or low only against the plain range the lab typed (bug sheet, 29 Dec 2026).
    flags = {typed: result_rows({"Hb": {"value": value, "reference_range": typed}})[0]["flag"]
             for value, typed in ((9.2, "12 - 16"), (17, "12 to 16"), (200, "< 200"), (200, "≤ 200"),
                                  (38, ">= 40"), (5, "M 13-17, F 12-15"), ("negative", "0 - 1"))}
    assert flags == {"12 - 16": "abnormal_low", "12 to 16": "abnormal_high", "< 200": "abnormal_high",
                     "≤ 200": None, ">= 40": "abnormal_low", "M 13-17, F 12-15": None, "0 - 1": None}


@pytest.mark.asyncio
async def test_the_platform_administrator_is_named_in_a_hospitals_audit_trail(db):  # noqa: F811
    assert record_platform_actor in {dependency.dependency for dependency in platform_router.dependencies}
    request = Request({"type": "http", "headers": [], "client": ("203.0.113.9", 1), "method": "POST", "path": "/"})
    hospital = Facility(id=uuid.uuid4(), code=f"PA{uuid.uuid4().hex[:8]}", name="Platform audit test", state_code="KA")
    db.add(hospital)
    await db.flush()
    known = User(id=uuid.uuid4(), keycloak_sub=f"platform-{uuid.uuid4()}", username=f"pa{uuid.uuid4().hex[:8]}",
                 full_name="Platform Admin", facility_id=hospital.id)
    db.add(known)
    await db.flush()

    await record_platform_actor(request, AuthUser(sub=known.keycloak_sub, roles=["superadmin"]), db)
    actor = get_current_actor()
    assert (actor.user_id, actor.role) == (known.id, "superadmin")
    # A platform login belongs to no hospital and may have no staff record.
    await record_platform_actor(request, AuthUser(sub="no-staff-record", roles=["superadmin"]), db)
    actor = get_current_actor()
    assert (actor.user_id, actor.role) == (None, "superadmin")
