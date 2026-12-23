"""Open live streams must not use up the database pool.

On 23 Dec 2026 a readiness check opened eleven notification streams as one nurse
and every other request to the API timed out until they were closed. A yielded
FastAPI dependency lives until the response ends, a stream ends when the browser
goes away, and three stream routes depended on get_db().

A stream must also end when the browser leaves. It did not: uvicorn drops data
sent to a closed connection without an error, so each closed page left its
stream running until the next restart.
"""
import asyncio
import inspect
import uuid

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute

from app.common import sse
from app.common.db import get_db
from app.main import app


def _uses_db(dependant) -> bool:
    return any(d.call is get_db or _uses_db(d) for d in dependant.dependencies)


def _stream_routes() -> dict[str, APIRoute]:
    return {
        route.path: route
        for route in _api_routes(app.router)
        if "LiveStream(" in inspect.getsource(route.endpoint)
    }


def _api_routes(router):
    for route in router.routes:
        if isinstance(route, APIRoute):
            yield route
        elif getattr(route, "original_router", None) is not None:
            yield from _api_routes(route.original_router)


def test_every_known_stream_is_found():
    """The check below proves nothing if it looks at no routes."""
    paths = " ".join(_stream_routes())
    for part in (
        "/pharmacy/stock-alerts",
        "/pathology/critical-alerts/stream",
        "/notifications/stream/facility/",
        "/notifications/stream/department/",
        "/queue/display/",
    ):
        assert part in paths, f"{part} not found among {paths}"


def test_no_stream_route_depends_on_a_database_session():
    holding = [path for path, route in _stream_routes().items() if _uses_db(route.dependant)]
    assert holding == [], f"these hold a pooled connection for as long as they are open: {holding}"


async def _frames():
    while True:
        yield ": keep-alive\n\n"


@pytest.mark.asyncio
async def test_one_account_cannot_open_streams_without_limit():
    user, colleague = uuid.uuid4(), uuid.uuid4()
    streams = [sse.counted_stream(user, _frames()) for _ in range(sse.MAX_STREAMS_PER_USER)]
    for stream in streams:
        await anext(stream)

    with pytest.raises(HTTPException) as refused:
        sse.refuse_too_many_streams(user)
    assert refused.value.status_code == 429
    sse.refuse_too_many_streams(colleague)

    await streams.pop().aclose()
    sse.refuse_too_many_streams(user)

    for stream in streams:
        await stream.aclose()
    assert user not in sse._open_streams, "closed streams must give their slot back"


@pytest.mark.asyncio
async def test_a_stream_ends_when_the_browser_leaves():
    """`send` never raises here, which is how uvicorn treats a closed connection."""
    user = uuid.uuid4()
    left = asyncio.Event()

    async def quiet():
        yield ": connected\n\n"
        await asyncio.Event().wait()

    async def receive():
        await left.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if message.get("body"):
            left.set()

    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}}
    stream = sse.LiveStream(sse.counted_stream(user, quiet()))
    await asyncio.wait_for(stream(scope, receive, send), timeout=2)
    assert user not in sse._open_streams


def test_every_event_stream_uses_the_response_that_notices_a_disconnect():
    plain = [
        route.path
        for route in _api_routes(app.router)
        if "text/event-stream" in inspect.getsource(route.endpoint)
    ]
    assert plain == [], f"return LiveStream from: {plain}"
