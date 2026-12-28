"""Async per-facility audit hash-chain sealer, verifier, and partition manager.

Implements the offline/background sealing lifecycle documented in migration 0003
and unlocked safely for one-way NULL -> non-NULL seal columns in migration 0109:

1. `seal_unsealed_logs(db)` walks unsealed `audit_logs` rows per facility in
   ascending `chain_seq` order, links each row's `prev_hash` to the previous
   `entry_hash` (or 64 zeros for chain_seq == 1), computes a canonical SHA-256
   `entry_hash`, signs it with HMAC-SHA256, and writes the 5 sealing columns
   (`prev_hash`, `entry_hash`, `signature`, `signer_key_id`, `sealed_at`).
2. `verify_facility_chains(db)` re-walks each facility's sealed rows in
   `chain_seq` order, checking gapless sequence continuity, hash linkage,
   recomputed SHA-256 digests, and signatures, and writes an
   `audit_integrity_checks` record per monthly partition.
3. `ensure_audit_partitions(db, months_ahead=3)` pre-creates upcoming monthly
   Postgres partitions (`audit_logs_YYYY_MM`) so writes never spill into
   `audit_logs_default`.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import uuid
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.models import AuditIntegrityCheck, AuditLog
from app.common.config import get_settings

logger = logging.getLogger(__name__)

GENESIS_HASH = "0" * 64


#: Rows sealed before AUDIT_SIGNING_KEY was required carry this id, and may have
#: been signed with PII_ENCRYPTION_KEY instead.
_LEGACY_KEY_ID = "hmac-sha256-v1"


class AuditSigningKeyMissing(RuntimeError):
    """Production has no key of its own to sign the audit chain with."""


def signing_key() -> tuple[bytes, str]:
    """The key new rows are signed with, and its id.

    Production must have its own. A signature made with a key that is public in
    this repository, or shared with the data it protects, proves nothing.
    """
    settings = get_settings()
    if settings.audit_signing_key:
        return settings.audit_signing_key.encode("utf-8"), settings.audit_signer_key_id
    if settings.environment.strip().lower() in {"prod", "production"}:
        raise AuditSigningKeyMissing("AUDIT_SIGNING_KEY is not set, so audit entries cannot be sealed")
    return b"healthdoc-dev-audit-key", settings.audit_signer_key_id


def _mac(key: bytes, entry_hash: str) -> str:
    return base64.urlsafe_b64encode(
        hmac.new(key, entry_hash.encode("ascii"), hashlib.sha256).digest()
    ).decode("ascii")


def _utc_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


def compute_entry_hash(row: AuditLog, prev_hash: str) -> str:
    """Deterministic canonical SHA-256 hex digest over immutable business columns + chain link."""
    payload: dict[str, Any] = {
        "id": str(row.id),
        "created_at": _utc_iso(row.created_at),
        "facility_id": str(row.facility_id),
        "user_id": str(row.user_id) if row.user_id is not None else None,
        "role": row.role,
        "department_id": str(row.department_id) if row.department_id is not None else None,
        "action": row.action,
        "resource_type": row.resource_type,
        "resource_id": str(row.resource_id) if row.resource_id is not None else None,
        "patient_id": str(row.patient_id) if row.patient_id is not None else None,
        "visit_id": str(row.visit_id) if row.visit_id is not None else None,
        "old_value": row.old_value,
        "new_value": row.new_value,
        "reason": row.reason,
        "ip_address": str(row.ip_address) if row.ip_address is not None else None,
        "device_id": row.device_id,
        "chain_seq": int(row.chain_seq),
        "prev_hash": prev_hash,
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def sign_entry_hash(entry_hash: str) -> tuple[str, str]:
    """Return `(signature, signer_key_id)` for a 64-char SHA-256 entry hash."""
    key, key_id = signing_key()
    return _mac(key, entry_hash), key_id


def verify_signature(entry_hash: str, signature: str | None, key_id: str | None) -> bool:
    if not signature:
        return False
    keys = [signing_key()[0]]
    legacy = get_settings().pii_encryption_key
    if key_id == _LEGACY_KEY_ID and legacy:
        keys.append(legacy.encode("utf-8"))
    return any(hmac.compare_digest(_mac(key, entry_hash), signature) for key in keys)


def partition_name_for(created_at: datetime) -> str:
    dt = created_at.astimezone(timezone.utc) if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
    return f"audit_logs_{dt.year:04d}_{dt.month:02d}"


async def ensure_audit_partitions(db: AsyncSession, months_ahead: int = 3) -> list[str]:
    """Create monthly `audit_logs_YYYY_MM` partitions from current month through `months_ahead`."""
    if db.bind is None or db.bind.dialect.name != "postgresql":
        return []

    now_utc = datetime.now(timezone.utc)
    month_anchor = date(now_utc.year, now_utc.month, 1)
    created: list[str] = []
    horizon = months_ahead if months_ahead >= 0 else 0
    for offset in range(0, horizon + 1):
        year = month_anchor.year + (month_anchor.month - 1 + offset) // 12
        month = (month_anchor.month - 1 + offset) % 12 + 1
        part_start = date(year, month, 1)
        next_year = year + (1 if month == 12 else 0)
        next_month = 1 if month == 12 else month + 1
        part_end = date(next_year, next_month, 1)
        part_name = f"audit_logs_{year:04d}_{month:02d}"

        exists = (
            await db.execute(
                text("SELECT to_regclass(:rel)"),
                {"rel": part_name},
            )
        ).scalar_one_or_none()
        if exists is not None:
            continue

        # Validate identifier characters strictly before formatting DDL.
        if not part_name.replace("_", "").isalnum():
            continue

        await db.execute(
            text(
                f"CREATE TABLE IF NOT EXISTS {part_name} "
                f"PARTITION OF audit_logs FOR VALUES FROM ('{part_start.isoformat()}') TO ('{part_end.isoformat()}')"
            )
        )
        created.append(part_name)
    if created:
        logger.info("audit partitions ensured: %s", ", ".join(created))
    return created


async def seal_unsealed_logs(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID | None = None,
    batch_size: int = 500,
    max_batches: int | None = None,
) -> dict[str, int]:
    """Seal pending `audit_logs` rows per facility in strict `chain_seq` order."""
    is_pg = db.bind is not None and db.bind.dialect.name == "postgresql"
    fac_query = select(AuditLog.facility_id).where(AuditLog.sealed_at.is_(None)).distinct()
    if facility_id is not None:
        fac_query = fac_query.where(AuditLog.facility_id == facility_id)

    facility_ids = list((await db.execute(fac_query)).scalars().all())
    sealed_total = 0

    for fid in facility_ids:
        if is_pg:
            lock_key = int.from_bytes(
                hashlib.sha256(f"audit_sealer:{fid}".encode("utf-8")).digest()[:8],
                "big",
                signed=True,
            )
            await db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": lock_key})

        last_sealed = (
            await db.execute(
                select(AuditLog.chain_seq, AuditLog.entry_hash)
                .where(
                    AuditLog.facility_id == fid,
                    AuditLog.sealed_at.is_not(None),
                    AuditLog.entry_hash.is_not(None),
                )
                .order_by(AuditLog.chain_seq.desc())
                .limit(1)
            )
        ).first()

        prev_hash = last_sealed[1].strip() if last_sealed and last_sealed[1] else GENESIS_HASH

        batches = 0
        while max_batches is None or batches < max_batches:
            unsealed_rows = list(
                (
                    await db.execute(
                        select(AuditLog)
                        .where(AuditLog.facility_id == fid, AuditLog.sealed_at.is_(None))
                        .order_by(AuditLog.chain_seq.asc())
                        .limit(batch_size)
                    )
                )
                .scalars()
                .all()
            )
            if not unsealed_rows:
                break

            now = datetime.now(timezone.utc)
            for row in unsealed_rows:
                entry_hash = compute_entry_hash(row, prev_hash)
                signature, signer_key_id = sign_entry_hash(entry_hash)
                await db.execute(
                    text(
                        """
                        UPDATE audit_logs
                        SET prev_hash = :prev_hash,
                            entry_hash = :entry_hash,
                            signature = :signature,
                            signer_key_id = :signer_key_id,
                            sealed_at = :sealed_at
                        WHERE id = :id
                          AND created_at = :created_at
                          AND sealed_at IS NULL
                        """
                    ),
                    {
                        "prev_hash": prev_hash,
                        "entry_hash": entry_hash,
                        "signature": signature,
                        "signer_key_id": signer_key_id,
                        "sealed_at": now,
                        "id": row.id,
                        "created_at": row.created_at,
                    },
                )
                prev_hash = entry_hash
                sealed_total += 1

            batches += 1
            if len(unsealed_rows) < batch_size:
                break

    await db.flush()
    # Raw SQL UPDATE bypasses SQLAlchemy's identity map; expire cached AuditLog
    # instances so same-session callers (e.g. verify_facility_chains) read the
    # freshly sealed hashes and signatures instead of stale NULL values.
    if sealed_total:
        db.expire_all()
    return {"sealed_count": sealed_total, "facilities_processed": len(facility_ids)}


async def verify_overdue_chains(
    db: AsyncSession, *, older_than: timedelta = timedelta(hours=20)
) -> list[AuditIntegrityCheck]:
    """Check each facility whose chain nobody has checked lately.

    Read from the stored checks, not from the caller's memory, so a restart or a
    second worker does not check the whole trail again."""
    recently = select(AuditIntegrityCheck.facility_id).where(
        AuditIntegrityCheck.checked_at > datetime.now(timezone.utc) - older_than)
    due = (await db.execute(
        select(AuditLog.facility_id)
        .where(AuditLog.sealed_at.is_not(None), AuditLog.facility_id.not_in(recently))
        .distinct()
    )).scalars().all()
    checks: list[AuditIntegrityCheck] = []
    for fid in due:
        checks.extend(await verify_facility_chains(db, facility_id=fid))
    return checks


async def verify_facility_chains(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID | None = None,
) -> list[AuditIntegrityCheck]:
    """Re-walk sealed `audit_logs` per facility and record partition integrity checks."""
    fac_query = select(AuditLog.facility_id).where(AuditLog.sealed_at.is_not(None)).distinct()
    if facility_id is not None:
        fac_query = fac_query.where(AuditLog.facility_id == facility_id)

    facility_ids = list((await db.execute(fac_query)).scalars().all())
    checked_at = datetime.now(timezone.utc)
    created_checks: list[AuditIntegrityCheck] = []

    for fid in facility_ids:
        rows = list(
            (
                await db.execute(
                    select(AuditLog)
                    .where(AuditLog.facility_id == fid, AuditLog.sealed_at.is_not(None))
                    .order_by(AuditLog.chain_seq.asc())
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .all()
        )
        if not rows:
            continue

        stats: dict[str, dict[str, Any]] = defaultdict(
            lambda: {
                "rows_checked": 0,
                "chain_valid": True,
                "signatures_valid": 0,
                "signatures_invalid": 0,
                "first_mismatch_id": None,
            }
        )

        expected_prev_hash = GENESIS_HASH
        expected_seq: int | None = None

        for row in rows:
            pname = partition_name_for(row.created_at)
            st = stats[pname]
            st["rows_checked"] += 1

            stored_prev = (row.prev_hash or "").strip()
            stored_hash = (row.entry_hash or "").strip()
            recomputed = compute_entry_hash(row, expected_prev_hash)

            seq_ok = expected_seq is None or int(row.chain_seq) == expected_seq
            link_ok = stored_prev == expected_prev_hash
            hash_ok = stored_hash == recomputed
            sig_ok = verify_signature(recomputed, row.signature, row.signer_key_id)

            if sig_ok:
                st["signatures_valid"] += 1
            else:
                st["signatures_invalid"] += 1

            if not (seq_ok and link_ok and hash_ok and sig_ok):
                st["chain_valid"] = False
                if st["first_mismatch_id"] is None:
                    st["first_mismatch_id"] = row.id

            expected_prev_hash = stored_hash or recomputed
            expected_seq = int(row.chain_seq) + 1

        for pname, st in sorted(stats.items()):
            check = AuditIntegrityCheck(
                id=uuid.uuid4(),
                facility_id=fid,
                partition_name=pname,
                checked_at=checked_at,
                rows_checked=st["rows_checked"],
                chain_valid=st["chain_valid"],
                signatures_valid=st["signatures_valid"],
                signatures_invalid=st["signatures_invalid"],
                first_mismatch_id=st["first_mismatch_id"],
                alerted=not st["chain_valid"],
            )
            db.add(check)
            created_checks.append(check)
            if not st["chain_valid"]:
                logger.error(
                    "audit chain does not verify: facility=%s partition=%s first_mismatch=%s",
                    fid, pname, st["first_mismatch_id"],
                )

    await db.flush()
    return created_checks
