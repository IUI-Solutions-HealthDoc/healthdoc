"""A value the database refuses is the caller's error, never a bare 500."""
import typing
import uuid

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from app.admissions.schemas import DischargeRequest
from app.common import enums
from app.common.db_errors import install
from app.encounters.schemas import DiagnosisCreate, EncounterCreate
from app.opd.schemas import VisitCreate, VisitTypeUpdate
from tests.pg_fixtures import TEST_DATABASE_URL

_FACILITY = "INSERT INTO facilities (id, code, name, state_code) VALUES (:id, :code, 'Refusals', 'TS')"
_DEPARTMENT = "INSERT INTO departments (id, name, code, facility_id) VALUES (:id, :name, 'X', :facility)"
_VISIT = (
    "INSERT INTO visits (id, visit_number, patient_id, facility_id, visit_type, visit_date, created_by) "
    "VALUES (:id, 'V', :id, :id, 'not-a-type', now(), :id)"
)


def _statements(case: str) -> list[tuple[str, dict]]:
    one, code = uuid.uuid4(), f"RF{uuid.uuid4().hex[:8]}"
    return {
        "duplicate": [(_FACILITY, {"id": one, "code": code}), (_FACILITY, {"id": uuid.uuid4(), "code": code})],
        "unknown reference": [(_DEPARTMENT, {"id": one, "name": "Patient Asha Rao", "facility": uuid.uuid4()})],
        "bad code": [(_VISIT, {"id": one})],
        "bad format": [("SELECT CAST(CAST(:value AS text) AS date)", {"value": "31/31/2026"})],
        "missing table": [("SELECT * FROM no_such_table", {})],
        "empty column": [(_FACILITY, {"id": one, "code": None})],
    }[case]


@pytest.fixture
def client():
    if not TEST_DATABASE_URL:
        pytest.skip("needs real PostgreSQL — run `make test-pg` from the repo root")
    app = FastAPI()
    install(app)

    @app.post("/refuse")
    async def refuse(case: str) -> None:
        engine = create_async_engine(TEST_DATABASE_URL, poolclass=NullPool)
        async with engine.connect() as conn:  # never committed
            for sql, values in _statements(case):
                await conn.execute(text(sql), values)

    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.parametrize(
    ("case", "status", "code"),
    [
        ("duplicate", 409, "already_exists"),
        ("unknown reference", 422, "unknown_reference"),
        ("bad code", 422, "value_not_allowed"),
        ("bad format", 422, "value_not_allowed"),
    ],
)
def test_a_refused_value_is_a_client_error(client, case, status, code):
    response = client.post("/refuse", params={"case": case})
    assert response.status_code == status, response.text
    assert response.json()["detail"]["code"] == code
    for leaked in ("Asha", "constraint", "INSERT", "asyncpg"):
        assert leaked not in response.text


def test_the_refused_field_is_named_when_the_constraint_names_it(client):
    detail = client.post("/refuse", params={"case": "bad code"}).json()["detail"]
    assert detail["field"] == "visit_type"


@pytest.mark.parametrize("case", ["missing table", "empty column"])
def test_a_real_server_fault_is_still_a_500(client, case):
    """Only refusals about the request's own values are softened."""
    assert client.post("/refuse", params={"case": case}).status_code == 500


@pytest.mark.parametrize(
    ("model", "field", "allowed"),
    [
        (VisitCreate, "visit_type", enums.VisitType),
        (VisitTypeUpdate, "visit_type", enums.VisitType),
        (DischargeRequest, "discharge_type", enums.DischargeType),
        (DiagnosisCreate, "diagnosis_type", enums.DiagnosisType),
    ],
)
def test_request_codes_match_the_database_codes(model: type[BaseModel], field, allowed):
    assert set(typing.get_args(model.model_fields[field].annotation)) == set(allowed.values())


def test_encounter_type_is_limited_to_known_codes():
    base = {"visit_id": uuid.uuid4(), "provider_user_id": uuid.uuid4()}
    assert EncounterCreate(**base, encounter_type="ward_round").encounter_type == "ward_round"
    with pytest.raises(ValueError):
        EncounterCreate(**base, encounter_type="walk-in")
