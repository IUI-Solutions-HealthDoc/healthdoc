"""An indent is refused with a reason, or taken back by whoever raised it (QA, 29 Dec 2026)."""

from __future__ import annotations

import uuid

import httpx
import pytest
from sqlalchemy import text

from app.auth.deps import AuthUser, DbUser, get_current_db_user, get_current_user
from app.common.db import get_db
from app.main import app

PATH = "/api/v1/pharmacy/indents"


@pytest.fixture
async def desk(db_session, inventory_seed):
    """A client that can act as the ward's nurse or as an admin."""

    async def override_db():
        yield db_session

    people = {
        "nurse": (inventory_seed["pharmacist_id"], ["nurse"]),
        "admin": (inventory_seed["doctor_id"], ["admin"]),
    }

    def sign_in(who: str) -> None:
        user_id, roles = people[who]
        app.dependency_overrides[get_current_user] = lambda: AuthUser(sub=who, username=who, roles=roles)
        app.dependency_overrides[get_current_db_user] = lambda: DbUser(
            id=user_id, keycloak_sub=who, username=who,
            facility_id=inventory_seed["facility_id"], roles=roles,
        )

    async def call(who: str, method: str, path: str = "", **kwargs) -> httpx.Response:
        sign_in(who)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.request(
                method, f"{PATH}{path}", headers={"Idempotency-Key": f"indent-{uuid.uuid4()}"}, **kwargs
            )

    app.dependency_overrides[get_db] = override_db
    yield call
    app.dependency_overrides.clear()


@pytest.fixture
def asked_for(inventory_seed):
    def body(quantity="2"):
        return {
            "department_id": str(inventory_seed["department_id"]),
            "items": [{"item_id": str(inventory_seed["medicine_id"]), "quantity_requested": quantity}],
        }

    return body


async def _raise_one(desk, asked_for) -> str:
    raised = await desk("nurse", "POST", json=asked_for())
    assert raised.status_code in (200, 201), raised.text
    return raised.json()["data"]["id"]


@pytest.mark.asyncio
async def test_a_refusal_needs_a_reason_and_the_ward_can_read_it(desk, asked_for):
    indent = await _raise_one(desk, asked_for)

    for reason in (None, "", "   "):
        silent = await desk("admin", "POST", f"/{indent}/approve", json={"approve": False, "reason": reason})
        assert silent.status_code == 422, "a ward told only 'no' can't know what to change"

    refused = await desk(
        "admin", "POST", f"/{indent}/approve", json={"approve": False, "reason": " Ask for the 500 mg strip. "}
    )
    assert refused.status_code == 200, refused.text

    listed = await desk("nurse", "GET")
    row = next(r for r in listed.json()["data"]["items"] if r["id"] == indent)
    assert (row["status"], row["decision_reason"]) == ("rejected", "Ask for the 500 mg strip.")


@pytest.mark.asyncio
async def test_only_the_requester_takes_an_indent_back_and_only_before_a_decision(desk, asked_for, db_session):
    indent = await _raise_one(desk, asked_for)

    assert (await desk("admin", "POST", f"/{indent}/cancel")).status_code == 403
    cancelled = await desk("nurse", "POST", f"/{indent}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["data"]["status"] == "cancelled"
    late = await desk("admin", "POST", f"/{indent}/approve", json={"approve": True})
    assert late.status_code == 409, "nobody approves what was taken back"

    decided = await _raise_one(desk, asked_for)
    assert (await desk("admin", "POST", f"/{decided}/approve", json={"approve": True})).status_code == 200
    assert (await desk("nurse", "POST", f"/{decided}/cancel")).status_code == 409

    assert (await desk("nurse", "POST", f"/{uuid.uuid4()}/cancel")).status_code == 404
    actions = (
        await db_session.execute(
            text("SELECT action FROM audit_logs WHERE resource_type = 'indents' AND resource_id = :id"),
            {"id": indent},
        )
    ).scalars().all()
    assert "cancel" in actions


@pytest.mark.asyncio
@pytest.mark.parametrize("quantity", ["0", "-1", "2.5", "99999999999999"])
async def test_an_indent_asks_for_whole_units(desk, asked_for, quantity):
    assert (await desk("nurse", "POST", json=asked_for(quantity))).status_code == 422
