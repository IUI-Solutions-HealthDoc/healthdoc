"""Scan files that were stored before a malware scanner was configured.

    python -m scripts.scan_stored_files

Takes each file still marked `skipped` or `failed`, scans the stored copy and
records the answer. An infected file stays in storage and can no longer be
opened. Safe to stop and run again: every answer is saved as it arrives.
"""
from __future__ import annotations

import asyncio
import logging
import sys
from collections import Counter

from sqlalchemy import select, update

from app.common.config import get_settings
from app.common.db import SessionLocal
from app.common.enums import ScanStatus
from app.files.minio_client import get_minio_client
from app.files.models import FileRecord
from app.files.scanner import scan
from app.radiology.models import RadiologyAttachment
from app.radiology.router import ATTACHMENT_BUCKET

log = logging.getLogger("healthdoc.files.scan_stored")

_UNSETTLED = (ScanStatus.SKIPPED.value, ScanStatus.FAILED.value)


def _read(bucket: str, key: str) -> bytes:
    response = get_minio_client().get_object(bucket, key)
    try:
        return response.read()
    finally:
        response.close()
        response.release_conn()


async def scan_stored_files() -> Counter[str]:
    async with SessionLocal() as db:
        files = (await db.execute(
            select(FileRecord.id, FileRecord.bucket, FileRecord.object_key)
            .where(FileRecord.scan_status.in_(_UNSETTLED), FileRecord.object_key.is_not(None))
        )).all()
        images = (await db.execute(
            select(RadiologyAttachment.id, RadiologyAttachment.file_key)
            .where(RadiologyAttachment.scan_status.in_(_UNSETTLED))
        )).all()
    work = [(FileRecord, *row) for row in files]
    work += [(RadiologyAttachment, row.id, ATTACHMENT_BUCKET, row.file_key) for row in images]

    seen: Counter[str] = Counter()
    for model, row_id, bucket, key in work:
        try:
            data = await asyncio.to_thread(_read, bucket, key)
        except Exception as exc:  # one missing object must not stop the rest
            log.error("could not read %s %s: %s", model.__tablename__, row_id, type(exc).__name__)
            seen["unreadable"] += 1
            continue
        status, found = await scan(data)
        if status is ScanStatus.INFECTED:
            log.warning("infected: %s %s found=%s", model.__tablename__, row_id, found)
        async with SessionLocal() as db:
            await db.execute(update(model).where(model.id == row_id).values(scan_status=status.value))
            await db.commit()
        seen[status.value] += 1
    return seen


def main() -> int:
    logging.basicConfig(level=logging.INFO)
    if not get_settings().clamav_host:
        print("CLAMAV_HOST is not set, so nothing can be scanned.", file=sys.stderr)
        return 2
    seen = asyncio.run(scan_stored_files())
    print(", ".join(f"{name}: {count}" for name, count in sorted(seen.items())) or "Nothing to scan.")
    # An unfinished run must not look finished to whoever scheduled it.
    return 1 if seen["failed"] or seen["unreadable"] else 0


if __name__ == "__main__":
    sys.exit(main())
