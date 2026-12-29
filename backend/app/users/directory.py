"""Who holds a realm role, read from Keycloak.

``users`` deliberately has no role column: Keycloak is the authority on roles
(auth/deps.get_current_db_user). Most screens only need the CALLER's roles,
which the token carries. A few need OTHER people's: reception's "Open today's
queue" and the appointment doctor picker listed every rostered person, so
nurses, the chief pharmacist and technicians appeared as consulting doctors
(QA, 15 Dec 2026). Those lists now ask Keycloak who holds ``doctor``.

The answer is cached briefly per role: a desk refreshes these pickers often
and role changes are rare. If Keycloak cannot be reached, the last answer is
used for up to ``STALE_FOR`` seconds; with no answer at all the caller gets a
503 rather than an unfiltered list. An unfiltered list is the defect itself.
"""
from __future__ import annotations

import asyncio
import logging
import time

import httpx
from fastapi import HTTPException

from app.users.service import KeycloakAdmin

logger = logging.getLogger(__name__)

FRESH_FOR = 60.0
STALE_FOR = 3600.0
_PAGE = 500

_cache: dict[str, tuple[float, frozenset[str]]] = {}
_lock = asyncio.Lock()


async def _fetch_role_members(role: str) -> frozenset[str]:
    admin = KeycloakAdmin()
    subs: set[str] = set()
    async with httpx.AsyncClient(timeout=5) as client:
        token = await admin._token(client)
        headers = {"Authorization": f"Bearer {token}"}
        url = f"{admin.base}/admin/realms/{admin.realm}/roles/{role}/users"
        first = 0
        while True:
            resp = await client.get(
                url, headers=headers, params={"first": first, "max": _PAGE, "briefRepresentation": "true"},
            )
            resp.raise_for_status()
            page = resp.json()
            subs.update(user["id"] for user in page)
            if len(page) < _PAGE:
                return frozenset(subs)
            first += _PAGE


async def realm_role_members(role: str) -> frozenset[str]:
    """Keycloak subjects (users.keycloak_sub) holding ``role``."""
    now = time.monotonic()
    cached = _cache.get(role)
    if cached and now - cached[0] < FRESH_FOR:
        return cached[1]
    async with _lock:
        cached = _cache.get(role)
        if cached and time.monotonic() - cached[0] < FRESH_FOR:
            return cached[1]
        try:
            members = await _fetch_role_members(role)
        except (httpx.HTTPError, HTTPException, KeyError, ValueError):
            logger.warning("Keycloak role lookup failed for role=%s", role, exc_info=True)
            if cached and time.monotonic() - cached[0] < STALE_FOR:
                return cached[1]
            raise HTTPException(
                503,
                detail={
                    "code": "role_directory_unavailable",
                    "message": f"Cannot confirm which staff hold the {role} role right now. Try again in a minute.",
                },
            ) from None
        _cache[role] = (time.monotonic(), members)
        return members


async def doctor_subs() -> frozenset[str]:
    return await realm_role_members("doctor")


async def _holders_of(*roles: str) -> frozenset[str]:
    members: set[str] = set()
    for role in roles:
        members |= await realm_role_members(role)
    return frozenset(members)


async def stock_approver_subs() -> frozenset[str]:
    """Staff who may stand behind a stock correction: whoever runs the store or answers for a department."""
    return await _holders_of("pharmacist", "admin", "supervisor", "hod")


async def controlled_drug_witness_subs() -> frozenset[str]:
    """Staff who may witness a controlled drug leaving the counter: those above, a doctor or a nurse."""
    return await _holders_of("pharmacist", "admin", "supervisor", "hod", "doctor", "nurse")
