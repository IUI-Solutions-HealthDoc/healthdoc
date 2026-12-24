"""Unified operational & compliance background worker.

Runs the three scheduled maintenance loops required for production readiness:
  1. Audit hash-chain sealing (every cycle) + monthly partition pre-creation
     (+3 months ahead) + daily hash-chain integrity verification.
  2. Facility KPI snapshot computation (yesterday + today in each facility's
     local timezone) every 15 minutes so `/reports` Facility KPIs stay populated.
  3. Transactional outbox stranded-event reaping (`reap_stranded`) and, when
     `OUTBOX_CLOUD_ENDPOINT` is configured, cloud delivery (`ship_pending`) with
     automatic redacted dead-letter capture on retry exhaustion.

Usage:
    python -m scripts.run_background_workers --once
    python -m scripts.run_background_workers            # continuous daemon
"""
from __future__ import annotations

import argparse
import asyncio
import logging
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy import select

from app.audit.sealer import (
    ensure_audit_partitions,
    seal_unsealed_logs,
    signing_key,
    verify_facility_chains,
)
from app.common.config import get_settings
from app.common.db import SessionLocal
from app.common.patient_scope import facility_today
from app.outbox.service import reap_stranded, ship_pending
from app.reports.service import produce_kpi_snapshots
from app.users.models import Facility

log = logging.getLogger("healthdoc.workers")

LOOP_INTERVAL = timedelta(seconds=60)
KPI_INTERVAL = timedelta(minutes=15)


async def _make_cloud_sender():
    settings = get_settings()
    endpoint = settings.outbox_cloud_endpoint
    if not endpoint:
        return None
    headers = {"Content-Type": "application/json"}
    if settings.outbox_cloud_token:
        headers["Authorization"] = f"Bearer {settings.outbox_cloud_token}"

    async def _send(event: dict[str, Any]) -> bool:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                endpoint,
                json={
                    "id": str(event["id"]),
                    "aggregate_type": event["aggregate_type"],
                    "aggregate_id": str(event["aggregate_id"]),
                    "facility_id": str(event["facility_id"]) if event.get("facility_id") else None,
                    "event_type": event["event_type"],
                    "sensitivity": event["sensitivity"],
                    "payload": event["payload"],
                },
                headers=headers,
            )
            return 200 <= resp.status_code < 300

    return _send


async def run_audit_cycle(*, verify_integrity: bool, ensure_partitions: bool) -> dict[str, int]:
    async with SessionLocal() as db:
        partitions_created = 0
        if ensure_partitions:
            partitions_created = len(await ensure_audit_partitions(db, months_ahead=3))
        sealed = await seal_unsealed_logs(db)
        checks_created = 0
        if verify_integrity:
            checks = await verify_facility_chains(db)
            checks_created = len(checks)
        await db.commit()
    return {
        "partitions_created": partitions_created,
        "sealed_count": sealed["sealed_count"],
        "checks_created": checks_created,
    }


async def run_kpi_cycle() -> int:
    total_snapshots = 0
    async with SessionLocal() as db:
        facilities = list(
            (await db.execute(select(Facility).where(Facility.is_active.is_(True)))).scalars().all()
        )
        for fac in facilities:
            today = await facility_today(db, fac.id)
            yesterday = today - timedelta(days=1)
            for target_day in (yesterday, today):
                snaps = await produce_kpi_snapshots(
                    db=db,
                    facility_id=fac.id,
                    period_start=target_day,
                    period_end=target_day,
                )
                total_snapshots += len(snaps)
        await db.commit()
    return total_snapshots


async def run_outbox_cycle() -> dict[str, int]:
    sender = await _make_cloud_sender()
    async with SessionLocal() as db:
        reaped = await reap_stranded(db, stale_minutes=10)
        sent = 0
        if sender is not None:
            sent = await ship_pending(db, sender, batch=100)
    return {"reaped": reaped, "sent": sent}


async def one_round(*, run_kpis: bool = True, verify_integrity: bool = True, ensure_partitions: bool = True) -> dict[str, Any]:
    audit_res = await run_audit_cycle(
        verify_integrity=verify_integrity,
        ensure_partitions=ensure_partitions,
    )
    kpi_snaps = await run_kpi_cycle() if run_kpis else 0
    outbox_res = await run_outbox_cycle()
    summary = {
        "audit": audit_res,
        "kpi_snapshots": kpi_snaps,
        "outbox": outbox_res,
    }
    log.info("worker round complete: %s", summary)
    return summary


async def main(once: bool) -> None:
    # Stop here rather than fail every round: the audit step runs first, so the
    # KPI and outbox steps would silently never run.
    signing_key()

    last_kpi_run: datetime | None = None
    last_daily_day: date | None = None

    while True:
        started = datetime.now(UTC)
        today_utc = started.date()
        do_daily = once or (last_daily_day != today_utc)
        do_kpis = once or (last_kpi_run is None) or (started - last_kpi_run >= KPI_INTERVAL)

        try:
            await one_round(
                run_kpis=do_kpis,
                verify_integrity=do_daily,
                ensure_partitions=do_daily,
            )
            if do_daily:
                last_daily_day = today_utc
            if do_kpis:
                last_kpi_run = started
        except Exception:
            log.exception("background worker round failed")
            if once:
                raise

        if once:
            return
        elapsed = datetime.now(UTC) - started
        await asyncio.sleep(max(1.0, (LOOP_INTERVAL - elapsed).total_seconds()))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--once", action="store_true", help="run one full worker round and exit")
    asyncio.run(main(parser.parse_args().once))
