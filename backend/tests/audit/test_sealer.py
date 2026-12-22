"""Tests for audit hash-chain sealing, verification, monitor actor display, and worker imports."""
from __future__ import annotations

import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from app.audit import router as audit_router
from app.audit.sealer import seal_unsealed_logs, verify_facility_chains
from app.auth.deps import DbUser
from app.users.models import Facility


async def _insert_audit_row(engine: AsyncEngine, facility_id: uuid.UUID, **overrides):
    columns = {
        "facility_id": facility_id,
        "action": "create",
        "resource_type": "sealer_test",
        **overrides,
    }
    col_names = ", ".join(columns)
    placeholders = ", ".join(f":{k}" for k in columns)
    async with engine.begin() as conn:
        result = await conn.execute(
            text(
                f"INSERT INTO audit_logs ({col_names}) VALUES ({placeholders}) "
                f"RETURNING id, created_at, chain_seq"
            ),
            columns,
        )
        return result.one()


def test_background_worker_imports_facility_model() -> None:
    """scripts.run_background_workers must import Facility from app.users.models."""
    from scripts import run_background_workers

    assert run_background_workers.Facility is Facility


@pytest.mark.asyncio
async def test_seal_then_verify_same_session_produces_valid_chain(
    engine: AsyncEngine, session_factory, facility_id: uuid.UUID
) -> None:
    """Same-session sealing + verification must not read stale NULL hashes from the identity map."""
    for idx in range(5):
        await _insert_audit_row(engine, facility_id, reason=f"row-{idx}")

    async with session_factory() as db:
        # Use batch_size=2 to also verify multi-batch draining seals all 5 rows in one pass.
        sealed = await seal_unsealed_logs(db, facility_id=facility_id, batch_size=2)
        assert sealed["sealed_count"] == 5
        assert sealed["facilities_processed"] == 1

        checks = await verify_facility_chains(db, facility_id=facility_id)
        await db.commit()

    assert len(checks) >= 1
    assert sum(c.rows_checked for c in checks) == 5
    for check in checks:
        assert check.chain_valid is True
        assert check.signatures_invalid == 0
        assert check.signatures_valid == check.rows_checked
        assert check.alerted is False
        assert check.first_mismatch_id is None


@pytest.mark.asyncio
async def test_monitor_audit_row_displays_monitor_username(
    engine: AsyncEngine, session_factory, facility_id: uuid.UUID, user_id: uuid.UUID
) -> None:
    """Monitor-triggered audit rows (user_id=NULL) format as 'monitor (<username>)'."""
    await _insert_audit_row(
        engine,
        facility_id,
        user_id=None,
        role="monitor",
        action="read",
        resource_type="monitor_summary",
        new_value='{"monitor_username": "patna.cmo", "monitor_sub": "mon-sub-1"}',
    )

    caller = DbUser(
        id=user_id,
        keycloak_sub="admin-sub",
        username="admin",
        facility_id=facility_id,
        roles=["admin"],
    )
    async with session_factory() as db:
        res = await audit_router.list_audit_logs(caller, db=db)

    assert len(res["items"]) == 1
    assert res["items"][0]["user_id"] is None
    assert res["items"][0]["user_display"] == "monitor (patna.cmo)"
