"""Outbox producer + shipper (B1-W6-01).

Delivery guarantee: AT-LEAST-ONCE with idempotency key (the event UUID).
The receiver must deduplicate on event id.

Flow:
  1. enqueue() — called inside the SAME transaction as the business write
  2. ship_pending() — background worker:
     a. Claim rows (status='in_flight', committed) so crashes don't lose them
     b. Send to cloud (cloud_send receives the event id for deduplication)
     c. Mark 'sent' on ack, or increment attempts on failure
     d. Exhausted rows (max attempts) move to 'dead_letter' — no infinite retry

A failed publish NEVER rolls back the business write.

Run one shipper for streams that require sequence order. Concurrent shippers preserve
at-least-once delivery but can send unrelated unlocked rows out of sequence.
"""
from datetime import datetime, timedelta, timezone
import json
import uuid
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.config import get_settings
from app.outbox.models import OutboxDeadLetter, OutboxEvent

MAX_ATTEMPTS = 5


def _facility_clause(column, facility_id: uuid.UUID | None):
    if facility_id is None:
        return None
    # Strict tenant isolation: never expose NULL-facility rows across tenants.
    return column == facility_id


def _bind_uuid(value: uuid.UUID | str | None, *, is_pg: bool) -> str | None:
    if value is None:
        return None
    if is_pg:
        return str(value)
    try:
        return uuid.UUID(str(value)).hex
    except ValueError:
        return str(value)


async def enqueue(
    db: AsyncSession,
    *,
    aggregate_type: str,
    aggregate_id: str,
    event_type: str,
    payload: dict[str, Any],
    sensitivity: str = "normal",
    facility_id: uuid.UUID | str | None = None,
) -> None:
    """Call inside the SAME transaction as the business write.

    Writes nothing while OUTBOX_EVENTS_ENABLED is off.
    """
    if not get_settings().outbox_events_enabled:
        return
    # CAST(... AS jsonb) is Postgres-only. Under SQLite it silently
    # coerces the JSON text to 0 (no numeric prefix -> NUMERIC affinity
    # -> 0), so this is dialect-gated rather than a bare literal.
    is_pg = db.bind is not None and db.bind.dialect.name == "postgresql"
    payload_expr = "CAST(:pl AS jsonb)" if is_pg else ":pl"
    fac_val = _bind_uuid(facility_id, is_pg=is_pg)
    new_id = _bind_uuid(uuid.uuid4(), is_pg=is_pg)
    aid_val = _bind_uuid(aggregate_id, is_pg=is_pg)
    await db.execute(
        text(
            f"""
        INSERT INTO outbox_events
            (id, aggregate_type, aggregate_id, facility_id, event_type, payload, sensitivity, status, attempts)
        VALUES (:id, :at, :aid, :fid, :et, {payload_expr}, :sev, 'pending', 0)
    """
        ),
        {
            "id": new_id,
            "at": aggregate_type,
            "aid": aid_val,
            "fid": fac_val,
            "et": event_type,
            "pl": json.dumps(payload),
            "sev": sensitivity,
        },
    )


def _decode_payload(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
            return {"value": parsed}
        except Exception:
            return {"raw": raw}
    return {}


async def ship_pending(db: AsyncSession, cloud_send, batch: int = 100) -> int:
    """Worker step: claim -> send -> mark. At-least-once with idempotency key.

    Exhausted rows (`attempts + 1 >= MAX_ATTEMPTS`) are marked `dead_letter`
    AND copied with PHI/secret redaction into `outbox_dead_letter` so operators
    can inspect and replay them from the Integration Console.
    """
    is_pg = db.bind is not None and db.bind.dialect.name == "postgresql"
    if is_pg:
        rows = (
            await db.execute(
                text(
                    """
            UPDATE outbox_events
            SET status = 'in_flight', updated_at = now()
            WHERE id IN (
                SELECT id FROM outbox_events
                WHERE status = 'pending'
                ORDER BY sequence ASC
                LIMIT :n
                FOR UPDATE SKIP LOCKED
            )
            RETURNING id, aggregate_type, aggregate_id, facility_id, event_type, payload, sensitivity, attempts
        """
                ),
                {"n": batch},
            )
        ).mappings().all()
    else:
        claimed = (
            await db.execute(
                select(OutboxEvent)
                .where(OutboxEvent.status == "pending")
                .order_by(OutboxEvent.sequence.asc())
                .limit(batch)
            )
        ).scalars().all()
        rows = []
        now = datetime.now(timezone.utc)
        for ev in claimed:
            ev.status = "in_flight"
            ev.updated_at = now
            rows.append(
                {
                    "id": ev.id,
                    "aggregate_type": ev.aggregate_type,
                    "aggregate_id": ev.aggregate_id,
                    "facility_id": ev.facility_id,
                    "event_type": ev.event_type,
                    "payload": ev.payload,
                    "sensitivity": ev.sensitivity,
                    "attempts": ev.attempts,
                }
            )

    if not rows:
        return 0

    await db.commit()

    sent = 0
    for r in rows:
        row_dict = dict(r)
        err_msg: str | None = None
        try:
            ok = bool(await cloud_send(row_dict))
        except Exception as exc:
            ok = False
            err_msg = f"{type(exc).__name__}: {exc}"

        now = datetime.now(timezone.utc)
        new_attempts = int(r["attempts"] or 0) + 1
        if ok:
            await db.execute(
                text(
                    """
                UPDATE outbox_events
                SET status = 'sent', attempts = :attempts, sent_at = :now, updated_at = :now
                WHERE id = :id
            """
                ),
                {"id": r["id"], "attempts": new_attempts, "now": now},
            )
            sent += 1
        else:
            failure_reason = err_msg or f"send failed at attempt {new_attempts}"
            exhausted = new_attempts >= MAX_ATTEMPTS
            next_status = "dead_letter" if exhausted else "pending"
            await db.execute(
                text(
                    """
                UPDATE outbox_events
                SET status = :status,
                    attempts = :attempts,
                    last_error = :err,
                    updated_at = :now
                WHERE id = :id
            """
                ),
                {
                    "id": r["id"],
                    "status": next_status,
                    "attempts": new_attempts,
                    "err": failure_reason,
                    "now": now,
                },
            )
            if exhausted:
                dl = OutboxDeadLetter(
                    id=uuid.uuid4(),
                    original_event_id=uuid.UUID(str(r["id"])),
                    aggregate_type=r["aggregate_type"],
                    aggregate_id=uuid.UUID(str(r["aggregate_id"])),
                    facility_id=uuid.UUID(str(r["facility_id"])) if r.get("facility_id") else None,
                    event_type=r["event_type"],
                    payload_redacted=redact_payload(_decode_payload(r.get("payload"))),
                    error_message=failure_reason,
                    failed_at=now,
                    replay_count=0,
                )
                db.add(dl)
        await db.commit()

    return sent


async def reap_stranded(db: AsyncSession, stale_minutes: int = 10) -> int:
    """Return in_flight rows older than `stale_minutes` back to pending."""
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=stale_minutes)
    is_pg = db.bind is not None and db.bind.dialect.name == "postgresql"
    if is_pg:
        result = await db.execute(
            text(
                """
            UPDATE outbox_events
            SET status = 'pending', updated_at = now()
            WHERE status = 'in_flight'
              AND updated_at < :cutoff
            RETURNING id
        """
            ),
            {"cutoff": cutoff},
        )
        reaped = len(result.all())
    else:
        rows = (
            await db.execute(
                select(OutboxEvent).where(
                    OutboxEvent.status == "in_flight",
                    OutboxEvent.updated_at < cutoff,
                )
            )
        ).scalars().all()
        reaped = len(rows)
        for ev in rows:
            ev.status = "pending"
    if reaped:
        await db.commit()
    return reaped


SENSITIVE_KEYS = {"password", "secret", "token", "otp", "aadhaar", "pan", "key", "authorization"}


def redact_payload(payload: dict[str, Any]) -> dict[str, Any]:
    redacted = {}
    for k, v in payload.items():
        if any(s in k.lower() for s in SENSITIVE_KEYS):
            redacted[k] = "[REDACTED]"
        elif isinstance(v, dict):
            redacted[k] = redact_payload(v)
        else:
            redacted[k] = v
    return redacted


async def list_events(
    db: AsyncSession,
    status_filter: str | None = None,
    aggregate_type: str | None = None,
    limit: int = 100,
    facility_id: uuid.UUID | None = None,
) -> list[OutboxEvent]:
    query = select(OutboxEvent).order_by(OutboxEvent.sequence.desc()).limit(limit)
    fac_clause = _facility_clause(OutboxEvent.facility_id, facility_id)
    if fac_clause is not None:
        query = query.where(fac_clause)
    if status_filter:
        query = query.where(OutboxEvent.status == status_filter.strip())
    if aggregate_type:
        query = query.where(OutboxEvent.aggregate_type == aggregate_type.strip())
    res = await db.execute(query)
    return list(res.scalars().all())


async def list_dead_letters(
    db: AsyncSession,
    limit: int = 100,
    facility_id: uuid.UUID | None = None,
) -> list[OutboxDeadLetter]:
    query = select(OutboxDeadLetter).order_by(OutboxDeadLetter.failed_at.desc()).limit(limit)
    fac_clause = _facility_clause(OutboxDeadLetter.facility_id, facility_id)
    if fac_clause is not None:
        query = query.where(fac_clause)
    res = await db.execute(query)
    return list(res.scalars().all())


async def replay_dead_letter(
    db: AsyncSession,
    dead_letter_id: uuid.UUID | str,
    facility_id: uuid.UUID | None = None,
) -> OutboxEvent:
    uid = uuid.UUID(str(dead_letter_id))
    dl_res = await db.execute(select(OutboxDeadLetter).where(OutboxDeadLetter.id == uid))
    dl = dl_res.scalar_one_or_none()
    if not dl or (facility_id is not None and dl.facility_id != facility_id):
        raise ValueError(f"Dead letter record {dead_letter_id} not found")

    dl.replay_count += 1
    new_event = OutboxEvent(
        id=uuid.uuid4(),
        aggregate_type=dl.aggregate_type,
        aggregate_id=dl.aggregate_id,
        facility_id=dl.facility_id,
        event_type=dl.event_type,
        payload=dl.payload_redacted,
        sensitivity="normal",
        status="pending",
        attempts=0,
    )
    db.add(new_event)
    await db.commit()
    await db.refresh(new_event)
    return new_event


async def get_metrics(db: AsyncSession, facility_id: uuid.UUID | None = None) -> dict[str, Any]:
    ev_fac = _facility_clause(OutboxEvent.facility_id, facility_id)
    dl_fac = _facility_clause(OutboxDeadLetter.facility_id, facility_id)

    def _ev_q(extra=None):
        q = select(func.count()).select_from(OutboxEvent)
        if ev_fac is not None:
            q = q.where(ev_fac)
        if extra is not None:
            q = q.where(extra)
        return q

    pending_count = (await db.execute(_ev_q(OutboxEvent.status == "pending"))).scalar() or 0
    in_flight_count = (await db.execute(_ev_q(OutboxEvent.status == "in_flight"))).scalar() or 0
    sent_count = (await db.execute(_ev_q(OutboxEvent.status == "sent"))).scalar() or 0
    dl_count = (await db.execute(_ev_q(OutboxEvent.status == "dead_letter"))).scalar() or 0
    total_count = (await db.execute(_ev_q())).scalar() or 0

    dl_q = select(func.count()).select_from(OutboxDeadLetter)
    if dl_fac is not None:
        dl_q = dl_q.where(dl_fac)
    dl_table_count = (await db.execute(dl_q)).scalar() or 0

    oldest_q = select(func.min(OutboxEvent.created_at)).where(OutboxEvent.status == "pending")
    if ev_fac is not None:
        oldest_q = oldest_q.where(ev_fac)
    oldest_pending = (await db.execute(oldest_q)).scalar()
    lag_seconds = 0.0
    if oldest_pending:
        now_dt = datetime.now(timezone.utc)
        if oldest_pending.tzinfo is None:
            now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
        lag_seconds = max(0.0, (now_dt - oldest_pending).total_seconds())

    return {
        "events_enabled": get_settings().outbox_events_enabled,
        "pending_count": pending_count,
        "in_flight_count": in_flight_count,
        "sent_count": sent_count,
        "dead_letter_count": max(dl_count, dl_table_count),
        "total_events": total_count,
        "delivery_lag_seconds": float(lag_seconds),
    }
