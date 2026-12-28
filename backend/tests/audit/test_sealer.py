"""Tests for audit hash-chain sealing, verification, monitor actor display, and worker imports."""
from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from app.audit import router as audit_router
from app.audit import sealer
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


def test_both_workers_refresh_kpis_through_one_function() -> None:
    """A server that runs only one of the two still gets its KPI figures."""
    from app.reports import service as reports_service
    from scripts import run_background_workers, run_monitor_capture

    assert reports_service.Facility is Facility
    assert run_background_workers.refresh_recent_kpis is reports_service.refresh_recent_kpis
    assert run_monitor_capture.refresh_recent_kpis is reports_service.refresh_recent_kpis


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


def _configure(monkeypatch, **values):
    settings = {
        "environment": "production", "audit_signing_key": "own-key",
        "audit_signer_key_id": "hmac-sha256-v2", "pii_encryption_key": "pii-key", **values,
    }
    monkeypatch.setattr(sealer, "get_settings", lambda: SimpleNamespace(**settings))


@pytest.mark.parametrize("environment", ["production", "Prod "])
def test_production_never_signs_with_a_borrowed_key(monkeypatch, environment) -> None:
    _configure(monkeypatch, audit_signing_key=None, environment=environment)
    with pytest.raises(sealer.AuditSigningKeyMissing):
        sealer.sign_entry_hash("a" * 64)


def test_rows_sealed_with_the_old_key_still_verify_and_new_ones_need_the_new_key(monkeypatch) -> None:
    _configure(monkeypatch, audit_signing_key="pii-key", audit_signer_key_id="hmac-sha256-v1")
    old_signature, old_id = sealer.sign_entry_hash("a" * 64)
    _configure(monkeypatch)
    assert sealer.verify_signature("a" * 64, old_signature, old_id)
    assert not sealer.verify_signature("a" * 64, old_signature, "hmac-sha256-v2")
    assert sealer.verify_signature("a" * 64, *sealer.sign_entry_hash("a" * 64))


@pytest.mark.asyncio
async def test_worker_without_a_key_stops_before_doing_anything(monkeypatch) -> None:
    from scripts import run_background_workers

    _configure(monkeypatch, audit_signing_key="")
    monkeypatch.setattr(run_background_workers, "one_round", lambda **_: pytest.fail("a round started"))
    with pytest.raises(sealer.AuditSigningKeyMissing):
        await run_background_workers.main(once=False)


def test_the_auditor_is_told_when_sealing_is_not_set_up(monkeypatch) -> None:
    from app.audit import compliance_router

    _configure(monkeypatch, audit_signing_key=None)
    with pytest.raises(HTTPException) as refused:
        compliance_router._require_signing_key()
    assert (refused.value.status_code, refused.value.detail["code"]) == (409, "audit_signing_key_missing")


@pytest.mark.asyncio
async def test_an_altered_row_is_found_and_logged(
    engine: AsyncEngine, session_factory, facility_id: uuid.UUID, caplog
) -> None:
    rows = [await _insert_audit_row(engine, facility_id, reason=f"row-{i}") for i in range(3)]
    async with session_factory() as db:
        await seal_unsealed_logs(db, facility_id=facility_id)
        await db.commit()
    async with engine.begin() as conn:
        # What someone with full database rights could do.
        await conn.execute(text("SET LOCAL session_replication_role = replica"))
        await conn.execute(text("UPDATE audit_logs SET reason = 'altered' WHERE id = :id"), {"id": rows[1].id})
    async with session_factory() as db:
        checks = await verify_facility_chains(db, facility_id=facility_id)
        await db.rollback()
    broken = [check for check in checks if not check.chain_valid]
    assert [check.first_mismatch_id for check in broken] == [rows[1].id]
    assert "audit chain does not verify" in caplog.text
