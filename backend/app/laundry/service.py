"""Laundry batch rules: linen is counted out, moves forward one step at a
time, and is counted back. What does not come back is reported, not hidden."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Bed, Ward
from app.laundry.models import (
    LINEN_ITEM_TYPES,
    LINEN_NEXT_STATUS,
    LinenBatch,
    LinenBatchEvent,
    LinenBatchItem,
    LinenWardPar,
)

OVERDUE_HOURS = 48


def _as_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def is_batch_overdue(batch: LinenBatch, *, now: datetime | None = None) -> bool:
    if batch.status == "returned":
        return False
    ref = now or datetime.now(UTC)
    return (ref - _as_utc(batch.collected_at)) > timedelta(hours=OVERDUE_HOURS)


def hours_in_laundry(batch: LinenBatch, *, now: datetime | None = None) -> int:
    end = _as_utc(batch.returned_at) if batch.returned_at is not None else (now or datetime.now(UTC))
    delta = end - _as_utc(batch.collected_at)
    return max(0, int(delta.total_seconds() // 3600))


class LaundryError(ValueError):
    def __init__(self, code: str, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


async def _scoped_ward(db: AsyncSession, ward_id: uuid.UUID, facility_id: uuid.UUID) -> Ward:
    ward = await db.get(Ward, ward_id)
    if ward is None or ward.facility_id != facility_id:
        raise LaundryError("ward_not_found", "Ward not found", 404)
    return ward


async def collect(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, items: list[tuple[str, int]],
    ward_id: uuid.UUID | None = None, bed_id: uuid.UUID | None = None, source: str | None = None,
    is_infected: bool = False, notes: str | None = None,
    vendor_name: str | None = None, challan_number: str | None = None,
) -> LinenBatch:
    source = (source or "").strip() or None
    if ward_id is None and source is None:
        raise LaundryError("source_required", "Say where the linen came from: a ward, or a place such as OT 2", 422)
    if ward_id is not None:
        await _scoped_ward(db, ward_id, facility_id)
    if bed_id is not None:
        bed = await db.get(Bed, bed_id)
        if bed is None or bed.ward_id != ward_id:
            raise LaundryError("bed_not_found", "Bed not found in that ward", 404)
    merged: dict[str, int] = {}
    for item_type, quantity in items:
        merged[item_type] = merged.get(item_type, 0) + quantity
    if not merged or any(q <= 0 for q in merged.values()):
        raise LaundryError("items_required", "Count at least one item", 422)
    now = datetime.now(UTC)
    batch = LinenBatch(
        id=uuid.uuid4(), facility_id=facility_id, ward_id=ward_id, bed_id=bed_id, source=source,
        is_infected=is_infected, status="collected", notes=(notes or "").strip() or None,
        vendor_name=(vendor_name or "").strip() or None,
        challan_number=(challan_number or "").strip() or None,
        collected_by=user_id, collected_at=now,
    )
    db.add(batch)
    for item_type, quantity in merged.items():
        db.add(LinenBatchItem(
            id=uuid.uuid4(), batch_id=batch.id, facility_id=facility_id, item_type=item_type, quantity=quantity,
            condemned_quantity=0,
        ))
    db.add(LinenBatchEvent(
        id=uuid.uuid4(), batch_id=batch.id, facility_id=facility_id, from_status=None, to_status="collected",
        notes="infected linen" if is_infected else None, changed_by=user_id, changed_at=now,
    ))
    await db.flush()
    return batch


async def get_scoped(db: AsyncSession, batch_id: uuid.UUID, facility_id: uuid.UUID, *, lock: bool = False) -> LinenBatch:
    stmt = select(LinenBatch).where(LinenBatch.id == batch_id, LinenBatch.facility_id == facility_id)
    if lock:
        stmt = stmt.with_for_update()
    batch = (await db.execute(stmt)).scalar_one_or_none()
    if batch is None:
        raise LaundryError("batch_not_found", "Laundry batch not found", 404)
    return batch


async def items_of(db: AsyncSession, batch_id: uuid.UUID) -> list[LinenBatchItem]:
    return list(
        (await db.execute(select(LinenBatchItem).where(LinenBatchItem.batch_id == batch_id).order_by(LinenBatchItem.item_type)))
        .scalars()
    )


async def advance(
    db: AsyncSession, batch: LinenBatch, *, to_status: str, user_id: uuid.UUID, notes: str | None = None,
    counts: dict[str, tuple[int, int]] | None = None,
) -> LinenBatch:
    """Move one step forward. Returning needs every line counted back as
    (returned, condemned); the rest of a line is missing."""
    expected = LINEN_NEXT_STATUS.get(batch.status)
    if expected is None:
        raise LaundryError("batch_returned", "This batch has already been returned")
    if to_status != expected:
        raise LaundryError("wrong_step", f"A {batch.status} batch goes to {expected} next, not {to_status}")
    now = datetime.now(UTC)
    if to_status == "returned":
        lines = await items_of(db, batch.id)
        counts = counts or {}
        if set(counts) != {line.item_type for line in lines}:
            raise LaundryError("count_every_item", "Count back every item type in the batch", 422)
        for line in lines:
            returned, condemned = counts[line.item_type]
            if returned < 0 or condemned < 0 or returned + condemned > line.quantity:
                raise LaundryError(
                    "count_exceeds_sent",
                    f"{line.item_type}: {returned} returned and {condemned} condemned is more than the {line.quantity} sent",
                    422,
                )
            line.returned_quantity, line.condemned_quantity = returned, condemned
        batch.returned_at = now
    notes = (notes or "").strip() or None
    db.add(LinenBatchEvent(
        id=uuid.uuid4(), batch_id=batch.id, facility_id=batch.facility_id, from_status=batch.status,
        to_status=to_status, notes=notes, changed_by=user_id, changed_at=now,
    ))
    batch.status = to_status
    await db.flush()
    return batch


async def summary(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    ward_id: uuid.UUID | None = None,
    ward_clause=None,
) -> dict:
    """Ward- and item-level linen accountability summary for NABH audits."""
    stmt = (
        select(LinenBatch, Ward.name)
        .outerjoin(Ward, Ward.id == LinenBatch.ward_id)
        .where(LinenBatch.facility_id == facility_id)
    )
    if ward_id is not None:
        stmt = stmt.where(LinenBatch.ward_id == ward_id)
    if ward_clause is not None:
        stmt = stmt.where(LinenBatch.ward_id.in_(select(Ward.id).where(ward_clause)))

    batch_rows = (await db.execute(stmt)).all()
    if not batch_rows:
        return {
            "total_open_batches": 0,
            "overdue_batches": 0,
            "total_collected": 0,
            "total_in_wash": 0,
            "total_ready": 0,
            "total_returned": 0,
            "total_condemned": 0,
            "total_missing": 0,
            "by_item_type": [],
            "by_ward": [],
        }

    batch_ids = [b.id for b, _ in batch_rows]
    items_by_batch: dict[uuid.UUID, list[LinenBatchItem]] = {}
    for line in (
        await db.execute(select(LinenBatchItem).where(LinenBatchItem.batch_id.in_(batch_ids)))
    ).scalars():
        items_by_batch.setdefault(line.batch_id, []).append(line)

    now = datetime.now(UTC)
    total_open_batches = 0
    overdue_batches = 0
    total_collected = 0
    total_in_wash = 0
    total_ready = 0
    total_returned = 0
    total_condemned = 0
    total_missing = 0

    overall_items: dict[str, dict[str, int]] = {}
    wards_acc: dict[tuple[uuid.UUID | None, str], dict] = {}

    for batch, ward_name in batch_rows:
        wkey = (batch.ward_id, ward_name or batch.source or "Central / Other")
        wentry = wards_acc.get(wkey)
        if wentry is None:
            wentry = {
                "ward_id": batch.ward_id,
                "ward_name": wkey[1],
                "open_batches": 0,
                "overdue_batches": 0,
                "collected": 0,
                "in_wash": 0,
                "ready": 0,
                "returned": 0,
                "condemned": 0,
                "missing": 0,
                "_items": {},
            }
            wards_acc[wkey] = wentry

        is_open = batch.status != "returned"
        if is_open:
            total_open_batches += 1
            wentry["open_batches"] += 1
            if is_batch_overdue(batch, now=now):
                overdue_batches += 1
                wentry["overdue_batches"] += 1

        for line in items_by_batch.get(batch.id, []):
            collected_q = line.quantity if batch.status == "collected" else 0
            in_wash_q = line.quantity if batch.status == "washing" else 0
            ready_q = line.quantity if batch.status == "ready" else 0
            ret_q = line.returned_quantity or 0 if not is_open else 0
            cond_q = line.condemned_quantity if not is_open else 0
            miss_q = (
                max(0, line.quantity - line.returned_quantity - line.condemned_quantity)
                if (not is_open and line.returned_quantity is not None)
                else 0
            )

            total_collected += collected_q
            total_in_wash += in_wash_q
            total_ready += ready_q
            total_returned += ret_q
            total_condemned += cond_q
            total_missing += miss_q

            wentry["collected"] += collected_q
            wentry["in_wash"] += in_wash_q
            wentry["ready"] += ready_q
            wentry["returned"] += ret_q
            wentry["condemned"] += cond_q
            wentry["missing"] += miss_q

            for bucket in (overall_items, wentry["_items"]):
                it = bucket.setdefault(
                    line.item_type,
                    {
                        "item_type": line.item_type,
                        "collected": 0,
                        "in_wash": 0,
                        "ready": 0,
                        "returned": 0,
                        "condemned": 0,
                        "missing": 0,
                    },
                )
                it["collected"] += collected_q
                it["in_wash"] += in_wash_q
                it["ready"] += ready_q
                it["returned"] += ret_q
                it["condemned"] += cond_q
                it["missing"] += miss_q

    by_ward = []
    for entry in sorted(wards_acc.values(), key=lambda w: w["ward_name"].lower()):
        item_map = entry.pop("_items")
        entry["by_item_type"] = sorted(item_map.values(), key=lambda x: x["item_type"])
        by_ward.append(entry)

    return {
        "total_open_batches": total_open_batches,
        "overdue_batches": overdue_batches,
        "total_collected": total_collected,
        "total_in_wash": total_in_wash,
        "total_ready": total_ready,
        "total_returned": total_returned,
        "total_condemned": total_condemned,
        "total_missing": total_missing,
        "by_item_type": sorted(overall_items.values(), key=lambda x: x["item_type"]),
        "by_ward": by_ward,
    }


async def set_pars(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, ward_id: uuid.UUID, levels: dict[str, int],
) -> None:
    # The ward row serialises two people saving the same ward.
    ward = (
        await db.execute(
            select(Ward).where(Ward.id == ward_id, Ward.facility_id == facility_id).with_for_update(key_share=True)
        )
    ).scalar_one_or_none()
    if ward is None:
        raise LaundryError("ward_not_found", "Ward not found", 404)
    now = datetime.now(UTC)
    existing = {
        par.item_type: par
        for par in (await db.execute(select(LinenWardPar).where(LinenWardPar.ward_id == ward_id))).scalars()
    }
    for item_type, quantity in levels.items():
        par = existing.get(item_type)
        if par is None:
            db.add(LinenWardPar(
                id=uuid.uuid4(), facility_id=facility_id, ward_id=ward_id, item_type=item_type,
                par_quantity=quantity, set_by=user_id, set_at=now,
            ))
        else:
            par.par_quantity, par.set_by, par.set_at = quantity, user_id, now
    await db.flush()


async def ward_stock(db: AsyncSession, *, facility_id: uuid.UUID, ward_id: uuid.UUID) -> list[dict]:
    """Each item's level, what is out, what was lost since the level was set,
    and so what should be in the ward. An item with no level is listed only
    while some of it is at the laundry."""
    pars = {
        par.item_type: par
        for par in (
            await db.execute(
                select(LinenWardPar).where(LinenWardPar.ward_id == ward_id, LinenWardPar.facility_id == facility_id)
            )
        ).scalars()
        if par.par_quantity > 0
    }
    of_ward = (LinenBatch.facility_id == facility_id, LinenBatch.ward_id == ward_id)
    out = dict((await db.execute(
        select(LinenBatchItem.item_type, func.sum(LinenBatchItem.quantity))
        .join(LinenBatch, LinenBatch.id == LinenBatchItem.batch_id)
        .where(*of_ward, LinenBatch.status != "returned")
        .group_by(LinenBatchItem.item_type)
    )).all())
    lost = dict((await db.execute(
        select(LinenBatchItem.item_type, func.sum(LinenBatchItem.quantity - LinenBatchItem.returned_quantity))
        .join(LinenBatch, LinenBatch.id == LinenBatchItem.batch_id)
        .join(
            LinenWardPar,
            (LinenWardPar.ward_id == LinenBatch.ward_id) & (LinenWardPar.item_type == LinenBatchItem.item_type),
        )
        .where(*of_ward, LinenBatch.status == "returned", LinenBatch.returned_at > LinenWardPar.set_at)
        .group_by(LinenBatchItem.item_type)
    )).all())
    rows = []
    for item_type in LINEN_ITEM_TYPES:
        par, at_laundry = pars.get(item_type), int(out.get(item_type) or 0)
        if par is None and not at_laundry:
            continue
        gone = int(lost.get(item_type) or 0) if par else 0
        rows.append({
            "item_type": item_type,
            "par_quantity": par.par_quantity if par else None,
            "set_at": par.set_at if par else None,
            "at_laundry": at_laundry,
            "lost": gone,
            "in_ward": max(0, par.par_quantity - at_laundry - gone) if par else None,
        })
    return rows
