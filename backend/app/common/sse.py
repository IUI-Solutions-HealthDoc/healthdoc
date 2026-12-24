"""Shared settings for the server-sent-event streams.

Every stream here goes browser -> Railway/Cloudflare edge (HTTP/2) -> nginx ->
uvicorn. A stream that stays silent is closed by an edge idle timer, and the
browser reports that as ``net::ERR_HTTP2_PROTOCOL_ERROR`` rather than as a
normal end of stream (QA, /emergency, 15 Dec 2026). A quiet laboratory is the
normal case for the critical-alert stream, so silence must still put bytes on
the wire: an SSE comment line, which EventSource ignores.
"""
from __future__ import annotations

import uuid
from collections.abc import AsyncGenerator, Iterator
from contextlib import aclosing, contextmanager

from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

#: Seconds of silence before a keep-alive comment is sent. Below the shortest
#: idle timeout of the edges we sit behind (Railway ~60 s, Cloudflare 100 s).
HEARTBEAT_SECONDS = 15.0

HEARTBEAT_FRAME = ": keep-alive\n\n"

#: ``no-transform`` stops an intermediary compressing (and so buffering) the
#: stream; ``X-Accel-Buffering`` turns buffering off in nginx for this response
#: even where a location forgets ``proxy_buffering off``.
SSE_HEADERS = {
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
}


class LiveStream(StreamingResponse):
    """A stream that ends when the browser goes away.

    Starlette stops listening for the disconnect when the server reports ASGI
    2.4, because sending should then raise. Our uvicorn reports 2.4 and drops
    the data silently, so every closed page left its stream running until the
    next restart. Reporting 2.3 here makes Starlette listen.
    """

    def __init__(self, frames: AsyncGenerator[str, None]) -> None:
        super().__init__(frames, media_type="text/event-stream", headers=SSE_HEADERS)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        asgi = {**scope.get("asgi", {}), "spec_version": "2.3"}
        await super().__call__({**scope, "asgi": asgi}, receive, send)


#: Live streams one signed-in account may hold open at once in this process.
#: This only stops a script. It must stay far above what a clinician with many
#: tabs can reach, because a refused stream means no critical lab alerts.
MAX_STREAMS_PER_USER = 50

_open_streams: dict[uuid.UUID, int] = {}


@contextmanager
def _counted(user_id: uuid.UUID) -> Iterator[None]:
    _open_streams[user_id] = _open_streams.get(user_id, 0) + 1
    try:
        yield
    finally:
        remaining = _open_streams[user_id] - 1
        if remaining:
            _open_streams[user_id] = remaining
        else:
            del _open_streams[user_id]


def refuse_too_many_streams(user_id: uuid.UUID) -> None:
    if _open_streams.get(user_id, 0) >= MAX_STREAMS_PER_USER:
        raise HTTPException(
            429,
            {
                "code": "too_many_live_streams",
                "message": "This account has too many live screens open. Close one and try again.",
            },
            headers={"Retry-After": "30"},
        )


async def counted_stream(user_id: uuid.UUID, frames: AsyncGenerator[str, None]) -> AsyncGenerator[str, None]:
    """Pass `frames` through while counting the stream against its user.

    Counted when the first frame is requested, not when the endpoint returns: a
    client that vanishes in between never starts the body, and a slot taken
    earlier would never be given back.
    """
    with _counted(user_id):
        async with aclosing(frames):
            async for frame in frames:
                yield frame
