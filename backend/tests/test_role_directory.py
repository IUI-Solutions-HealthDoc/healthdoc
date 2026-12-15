"""app.users.directory: who holds a realm role, with a short cache."""
from __future__ import annotations

import httpx
import pytest
from fastapi import HTTPException

from app.users import directory

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _empty_cache():
    directory._cache.clear()
    yield
    directory._cache.clear()


async def test_members_are_cached_and_refetched_after_expiry(monkeypatch):
    calls = []

    async def fetch(role):
        calls.append(role)
        return frozenset({f"{role}-{len(calls)}"})

    monkeypatch.setattr(directory, "_fetch_role_members", fetch)
    first = await directory.realm_role_members("doctor")
    assert await directory.realm_role_members("doctor") == first
    assert calls == ["doctor"]
    monkeypatch.setattr(directory, "FRESH_FOR", -1.0)
    assert await directory.realm_role_members("doctor") != first


async def test_outage_uses_the_last_answer_then_refuses(monkeypatch):
    async def ok(role):
        return frozenset({"doc-1"})

    async def down(role):
        raise httpx.ConnectError("keycloak down")

    monkeypatch.setattr(directory, "_fetch_role_members", ok)
    await directory.realm_role_members("doctor")
    monkeypatch.setattr(directory, "FRESH_FOR", -1.0)
    monkeypatch.setattr(directory, "_fetch_role_members", down)
    assert await directory.realm_role_members("doctor") == {"doc-1"}

    directory._cache.clear()
    with pytest.raises(HTTPException) as refused:
        await directory.realm_role_members("doctor")
    # Never an unfiltered list: that was the defect.
    assert refused.value.status_code == 503
    assert refused.value.detail["code"] == "role_directory_unavailable"
