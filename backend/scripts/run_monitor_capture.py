"""Capture every active facility's pulse for the control room, and keep the
KPI figures and the audit seal up to date.

Usage:
    python -m scripts.run_monitor_capture --once
    python -m scripts.run_monitor_capture            # every 15 minutes until stopped

Each round commits on its own, so a crash loses at most one round. Captures
older than the retention window are deleted at the end of a round: the board
reads the last day, and trends beyond 90 days belong in a daily rollup.

KPIs and sealing are `run_background_workers`' job. They run here too because a
server without that service showed no KPI after the day someone pressed
Recalculate, and left the audit trail unsealed. Where both run, locks in the
database let one do the work. Outbox delivery stays with that service alone.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete

from app.audit.sealer import (
    AuditSigningKeyMissing,
    ensure_audit_partitions,
    seal_unsealed_logs,
    verify_overdue_chains,
)
from app.common.db import SessionLocal
from app.monitor.models import FacilityPulse
from app.monitor.service import CAPTURE_INTERVAL, capture_all
from app.reports.service import refresh_recent_kpis

RETENTION = timedelta(days=90)
log = logging.getLogger("monitor.capture")


async def one_round() -> int:
    now = datetime.now(UTC)
    async with SessionLocal() as db:
        captured = await capture_all(db, now=now)
        await db.execute(delete(FacilityPulse).where(FacilityPulse.captured_at < now - RETENTION))
        await db.commit()
    log.info("captured %d facilities at %s", captured, now.isoformat())
    return captured


async def kpi_round() -> int:
    async with SessionLocal() as db:
        stored = await refresh_recent_kpis(db)
        await db.commit()
    log.info("stored %d KPI figures", stored)
    return stored


async def audit_round() -> int:
    async with SessionLocal() as db:
        await ensure_audit_partitions(db)
        await db.commit()
        try:
            sealed = (await seal_unsealed_logs(db))["sealed_count"]
        except AuditSigningKeyMissing:
            log.warning("audit entries are not sealed here: AUDIT_SIGNING_KEY is not set")
            return 0
        checks = await verify_overdue_chains(db)
        await db.commit()
    log.info("sealed %d audit entries, wrote %d checks", sealed, len(checks))
    return sealed


async def main(once: bool) -> None:
    while True:
        started = datetime.now(UTC)
        # Each step on its own: a failed KPI must not leave the board empty.
        for step in (one_round, kpi_round, audit_round):
            try:
                await step()
            except Exception:
                # Keep the loop alive; the board shows facilities as not
                # reporting once captures stop, which is the signal an operator
                # needs.
                log.exception("%s failed", step.__name__)
                if once:
                    raise
        if once:
            return
        elapsed = datetime.now(UTC) - started
        await asyncio.sleep(max(0.0, (CAPTURE_INTERVAL - elapsed).total_seconds()))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--once", action="store_true", help="capture one round and exit")
    asyncio.run(main(parser.parse_args().once))
