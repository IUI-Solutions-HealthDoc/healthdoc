"""Refuse access tokens issued before their user signed out.

Signing out ends the Keycloak session, but an access token already issued stays
valid until it expires, up to 15 minutes. Someone who copied one could go on
reading records after the user had left the desk.
"""
from __future__ import annotations

import asyncio
import logging
import time

from redis.exceptions import RedisError

from app.common.redis import get_redis

log = logging.getLogger("healthdoc.auth")

#: Longer than any access token lives (accessTokenLifespan is 15 minutes).
_KEEP_SECONDS = 3600
_WAIT_SECONDS = 0.5


async def sign_out(session_id: str | None) -> None:
    if not session_id:
        return
    try:
        async with asyncio.timeout(_WAIT_SECONDS):
            await get_redis().set(f"signed_out:{session_id}", int(time.time()), ex=_KEEP_SECONDS)
    except (RedisError, OSError, TimeoutError) as exc:
        log.error("sign-out not recorded, the token stays valid until it expires: %s", type(exc).__name__)


async def is_signed_out(session_id: str | None, issued_at: int) -> bool:
    """Compared with the issue time, not the session alone: when Keycloak could
    not be reached at sign-out its session survives, and the next sign-in gets
    new tokens for the same session."""
    if not session_id:
        return False
    try:
        async with asyncio.timeout(_WAIT_SECONDS):
            at = await get_redis().get(f"signed_out:{session_id}")
    except (RedisError, OSError, TimeoutError) as exc:
        # Refusing here would sign out the whole hospital whenever Redis stops.
        log.error("could not check for a sign-out: %s", type(exc).__name__)
        return False
    return at is not None and issued_at <= int(at)
