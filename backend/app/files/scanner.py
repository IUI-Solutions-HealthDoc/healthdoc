"""Ask ClamAV whether an upload may be stored (§4A.4).

Without CLAMAV_HOST nothing is scanned and the row says `skipped`. With it, an
upload is stored only after the scanner says it is clean. A scanner that cannot
answer refuses the upload: accepting the file would make stopping the scanner
the way past it.

Speaks clamd's INSTREAM command directly. It is one short exchange, and a
client package would be one more dependency to keep patched.
"""
from __future__ import annotations

import asyncio
import logging
import struct
import uuid

from fastapi import HTTPException

from app.common.config import get_settings
from app.common.enums import ScanStatus

log = logging.getLogger("healthdoc.files.scanner")

_CHUNK_BYTES = 64 * 1024
_TIMEOUT_SECONDS = 30


async def _ask_clamd(host: str, port: int, data: bytes) -> str:
    reader, writer = await asyncio.open_connection(host, port)
    try:
        writer.write(b"zINSTREAM\0")
        for start in range(0, len(data), _CHUNK_BYTES):
            chunk = data[start : start + _CHUNK_BYTES]
            writer.write(struct.pack("!I", len(chunk)) + chunk)
            await writer.drain()
        writer.write(struct.pack("!I", 0))
        await writer.drain()
        return (await reader.read(4096)).rstrip(b"\0").decode("utf-8", "replace")
    finally:
        writer.close()


async def scan(data: bytes) -> tuple[ScanStatus, str | None]:
    """The verdict, and the name of what was found."""
    settings = get_settings()
    if not settings.clamav_host:
        return ScanStatus.SKIPPED, None
    try:
        async with asyncio.timeout(_TIMEOUT_SECONDS):
            reply = await _ask_clamd(settings.clamav_host, settings.clamav_port, data)
    except (OSError, TimeoutError) as exc:
        log.error("malware scanner did not answer: %s", type(exc).__name__)
        return ScanStatus.FAILED, None
    if reply == "stream: OK":
        return ScanStatus.CLEAN, None
    if reply.endswith(" FOUND"):
        return ScanStatus.INFECTED, reply.removeprefix("stream: ").removesuffix(" FOUND")
    log.error("malware scanner gave an unexpected answer: %.200s", reply)
    return ScanStatus.FAILED, None


async def require_clean(data: bytes, *, facility_id: uuid.UUID, user_id: uuid.UUID) -> ScanStatus:
    """Raise unless `data` may be stored; otherwise the status to record."""
    status, found = await scan(data)
    if status is ScanStatus.INFECTED:
        # The log is the record: the refusal rolls back anything written here.
        log.warning("infected upload refused: found=%s facility=%s user=%s", found, facility_id, user_id)
        raise HTTPException(422, {
            "code": "file_infected",
            "message": "This file contains malware and was not saved. Tell your IT team.",
        })
    if status is ScanStatus.FAILED:
        raise HTTPException(503, {
            "code": "scan_unavailable",
            "message": "The file could not be checked for malware, so it was not saved. Try again shortly.",
        })
    return status
