"""Shared settings for the server-sent-event streams.

Every stream here goes browser -> Railway/Cloudflare edge (HTTP/2) -> nginx ->
uvicorn. A stream that stays silent is closed by an edge idle timer, and the
browser reports that as ``net::ERR_HTTP2_PROTOCOL_ERROR`` rather than as a
normal end of stream (QA, /emergency, 15 Dec 2026). A quiet laboratory is the
normal case for the critical-alert stream, so silence must still put bytes on
the wire: an SSE comment line, which EventSource ignores.
"""
from __future__ import annotations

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
