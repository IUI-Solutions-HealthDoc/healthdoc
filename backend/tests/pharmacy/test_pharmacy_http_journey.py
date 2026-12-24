"""Live PostgreSQL HTTP journey replacing PR #397's invalid xfailed Pharmacy test."""

from __future__ import annotations

import uuid
from decimal import Decimal

import httpx
import pytest
from sqlalchemy import text

from app.auth.deps import (
    AuthUser,
    DbUser,
    get_current_db_user,
    get_current_user,
)
from app.common.db import get_db
from app.main import app


@pytest.mark.asyncio
async def test_prescription_dispense_ledger_and_reorder_alert(db_session, pharmacy_seed):
    auth_user = AuthUser(
        sub="pharmacy-http-journey",
        username="pharmacy-http-journey",
        roles=["pharmacist"],
    )
    db_user = DbUser(
        id=pharmacy_seed["pharmacist_id"],
        keycloak_sub=auth_user.sub,
        username=auth_user.username,
        facility_id=pharmacy_seed["facility_id"],
        roles=auth_user.roles,
    )

    async def override_db():
        yield db_session

    app.dependency_overrides[get_current_user] = lambda: auth_user
    app.dependency_overrides[get_current_db_user] = lambda: db_user
    app.dependency_overrides[get_db] = override_db
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            queue = await client.get("/api/v1/pharmacy/queue")
            assert queue.status_code == 200, queue.text
            assert any(
                row["prescription_id"] == str(pharmacy_seed["prescription_id"])
                for row in queue.json()["data"]["items"]
            )

            dispensed = await client.post(
                "/api/v1/pharmacy/dispenses",
                json={
                    "prescription_id": str(pharmacy_seed["prescription_id"]),
                    "items": [
                        {
                            "prescription_item_id": str(pharmacy_seed["prescription_item_id"]),
                            "quantity_dispensed": "26",
                        }
                    ],
                    "allow_partial": False,
                },
                headers={"Idempotency-Key": f"dispense-{uuid.uuid4()}"},
            )
            assert dispensed.status_code == 201, dispensed.text
            dispense_id = dispensed.json()["data"]["id"]

            ledger_quantity = (
                await db_session.execute(
                    text(
                        "SELECT COALESCE(SUM(-quantity), 0) FROM stock_ledger "
                        "WHERE reference_id=:dispense_id"
                    ),
                    {"dispense_id": uuid.UUID(dispense_id)},
                )
            ).scalar_one()
            assert ledger_quantity == Decimal("26")

            alerts = await client.get("/api/v1/pharmacy/inventory/reorder-alerts")
            assert alerts.status_code == 200, alerts.text
            assert any(
                row["item_id"] == str(pharmacy_seed["medicine_id"])
                and Decimal(str(row["current_stock"])) == Decimal("0")
                for row in alerts.json()["data"]["items"]
            )
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_current_db_user, None)
        app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_an_approved_indent_can_be_issued_over_http(db_session, inventory_seed):
    """The route hashed a dict where the hasher takes a model, so every issue
    failed before reaching the service the other indent tests call directly."""
    db_user = DbUser(
        id=inventory_seed["pharmacist_id"],
        keycloak_sub="indent-http",
        username="indent-http",
        facility_id=inventory_seed["facility_id"],
        roles=["pharmacist"],
    )

    async def override_db():
        yield db_session

    indent_id = uuid.uuid4()
    await db_session.execute(
        text(
            "INSERT INTO indents (id, facility_id, department_id, status, created_by, approved_by) "
            "VALUES (:id, :facility, :department, 'approved', :user, :hod)"
        ),
        {
            "id": indent_id,
            "facility": inventory_seed["facility_id"],
            "department": inventory_seed["department_id"],
            "user": inventory_seed["pharmacist_id"],
            "hod": inventory_seed["doctor_id"],
        },
    )
    await db_session.execute(
        text(
            "INSERT INTO indent_items (id, indent_id, item_id, quantity_requested) "
            "VALUES (:id, :indent, :item, 2)"
        ),
        {"id": uuid.uuid4(), "indent": indent_id, "item": inventory_seed["medicine_id"]},
    )

    app.dependency_overrides[get_current_user] = lambda: AuthUser(
        sub="indent-http", username="indent-http", roles=["pharmacist"]
    )
    app.dependency_overrides[get_current_db_user] = lambda: db_user
    app.dependency_overrides[get_db] = override_db
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            url = f"/api/v1/pharmacy/indents/{indent_id}/issue"
            headers = {"Idempotency-Key": f"issue-{uuid.uuid4()}"}
            issued = await client.post(url, headers=headers)
            assert issued.status_code == 200, issued.text
            assert issued.json()["data"]["status"] == "issued"

            replayed = await client.post(url, headers=headers)
            assert replayed.status_code == 200, "a retry with the same key returns the first answer"
            other = await client.post(f"/api/v1/pharmacy/indents/{uuid.uuid4()}/issue", headers=headers)
            assert other.status_code in (409, 422), "the key belongs to the first indent"
    finally:
        app.dependency_overrides.clear()
