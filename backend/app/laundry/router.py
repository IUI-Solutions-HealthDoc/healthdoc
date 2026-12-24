"""Laundry: linen collected from wards, washed, and counted back.

Ward staff and the services supervisor collect and track batches; the counts
on return show what was condemned and what went missing.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Bed, Ward
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.idempotency import check_idempotency, hash_request_body, record_idempotent_response
from app.laundry import service
from app.laundry.models import (
    LINEN_BATCH_STATUSES,
    LINEN_ITEM_TYPES,
    LinenBatch,
    LinenBatchEvent,
    LinenBatchItem,
)
from app.users.models import User
from app.wards.scope import ensure_ward_in_scope, ward_filter

_STAFF = ("nurse", "admin", "hod", "supervisor")
_SETS_LEVELS = ("admin", "hod", "supervisor")

router = APIRouter(prefix="/laundry", tags=["laundry"], dependencies=[Depends(require_roles(*_STAFF))])

ItemType = Literal[LINEN_ITEM_TYPES]  # type: ignore[valid-type]
BatchStatus = Literal[LINEN_BATCH_STATUSES]  # type: ignore[valid-type]


async def _idempotency_key(idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None) -> str:
    if not idempotency_key:
        raise HTTPException(400, {"code": "missing_idempotency_key", "message": "Idempotency-Key header is required"})
    return idempotency_key


def _refused(exc: service.LaundryError) -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message})


class LinenLine(BaseModel):
    item_type: ItemType
    quantity: int = Field(ge=1, le=1000)


class BatchCreate(BaseModel):
    ward_id: uuid.UUID | None = None
    bed_id: uuid.UUID | None = None
    source: str | None = Field(default=None, max_length=120)
    is_infected: bool = False
    notes: str | None = Field(default=None, max_length=500)
    vendor_name: str | None = Field(default=None, max_length=120)
    challan_number: str | None = Field(default=None, max_length=80)
    items: list[LinenLine] = Field(min_length=1, max_length=len(LINEN_ITEM_TYPES))


CollectBatchRequest = BatchCreate


class ReturnCount(BaseModel):
    item_type: ItemType
    returned: int = Field(ge=0, le=1000)
    condemned: int = Field(default=0, ge=0, le=1000)


class BatchAdvance(BaseModel):
    status: Literal["washing", "ready", "returned"]
    notes: str | None = Field(default=None, max_length=500)
    counts: list[ReturnCount] | None = None


class LineOut(BaseModel):
    item_type: str
    quantity: int
    returned_quantity: int | None
    condemned_quantity: int
    missing_quantity: int | None


class BatchEventOut(BaseModel):
    from_status: str | None
    to_status: str
    notes: str | None
    changed_by: str
    changed_at: datetime


class BatchOut(BaseModel):
    id: uuid.UUID
    ward_id: uuid.UUID | None
    ward_name: str | None
    bed_number: str | None
    source: str | None
    is_infected: bool
    status: str
    notes: str | None
    vendor_name: str | None = None
    challan_number: str | None = None
    is_overdue: bool = False
    hours_in_laundry: int | None = None
    collected_at: datetime
    returned_at: datetime | None
    items: list[LineOut]


LinenBatchOut = BatchOut


class ItemSummaryOut(BaseModel):
    item_type: str
    collected: int = 0
    in_wash: int
    ready: int = 0
    returned: int
    condemned: int
    missing: int


class WardSummaryOut(BaseModel):
    ward_id: uuid.UUID | None
    ward_name: str
    open_batches: int
    overdue_batches: int
    collected: int = 0
    in_wash: int
    ready: int = 0
    returned: int
    condemned: int
    missing: int
    by_item_type: list[ItemSummaryOut]


class LaundrySummaryOut(BaseModel):
    total_open_batches: int
    overdue_batches: int
    total_collected: int = 0
    total_in_wash: int
    total_ready: int = 0
    total_returned: int
    total_condemned: int
    total_missing: int
    by_item_type: list[ItemSummaryOut]
    by_ward: list[WardSummaryOut]


class ParLine(BaseModel):
    item_type: ItemType
    par_quantity: int = Field(ge=0, le=5000)


class ParsSave(BaseModel):
    levels: list[ParLine] = Field(min_length=1, max_length=len(LINEN_ITEM_TYPES))

    @model_validator(mode="after")
    def _one_line_per_item(self) -> ParsSave:
        if len({line.item_type for line in self.levels}) != len(self.levels):
            raise ValueError("Give each item type once")
        return self


class StockLineOut(BaseModel):
    item_type: str
    #: None when no level is set for the item.
    par_quantity: int | None
    set_at: datetime | None
    at_laundry: int
    #: Condemned or missing since the level was set.
    lost: int
    in_ward: int | None


class WardStockOut(BaseModel):
    ward_id: uuid.UUID
    ward_name: str
    items: list[StockLineOut]


async def _out_many(db: AsyncSession, batches: list[LinenBatch]) -> list[BatchOut]:
    if not batches:
        return []
    ward_ids = {b.ward_id for b in batches if b.ward_id is not None}
    bed_ids = {b.bed_id for b in batches if b.bed_id is not None}
    batch_ids = [b.id for b in batches]

    wards_map: dict[uuid.UUID, str] = {}
    if ward_ids:
        wards_map = {
            wid: name
            for wid, name in (
                await db.execute(select(Ward.id, Ward.name).where(Ward.id.in_(ward_ids)))
            ).all()
        }

    beds_map: dict[uuid.UUID, str] = {}
    if bed_ids:
        beds_map = {
            bid: num
            for bid, num in (
                await db.execute(select(Bed.id, Bed.bed_number).where(Bed.id.in_(bed_ids)))
            ).all()
        }

    items_map: dict[uuid.UUID, list[LinenBatchItem]] = {}
    for line in (
        await db.execute(
            select(LinenBatchItem)
            .where(LinenBatchItem.batch_id.in_(batch_ids))
            .order_by(LinenBatchItem.item_type)
        )
    ).scalars():
        items_map.setdefault(line.batch_id, []).append(line)

    now = datetime.now(UTC)
    return [
        BatchOut(
            id=batch.id,
            ward_id=batch.ward_id,
            ward_name=wards_map.get(batch.ward_id) if batch.ward_id else None,
            bed_number=beds_map.get(batch.bed_id) if batch.bed_id else None,
            source=batch.source,
            is_infected=batch.is_infected,
            status=batch.status,
            notes=batch.notes,
            vendor_name=batch.vendor_name,
            challan_number=batch.challan_number,
            is_overdue=service.is_batch_overdue(batch, now=now),
            hours_in_laundry=service.hours_in_laundry(batch, now=now),
            collected_at=batch.collected_at,
            returned_at=batch.returned_at,
            items=[
                LineOut(
                    item_type=line.item_type,
                    quantity=line.quantity,
                    returned_quantity=line.returned_quantity,
                    condemned_quantity=line.condemned_quantity,
                    missing_quantity=None
                    if line.returned_quantity is None
                    else line.quantity - line.returned_quantity - line.condemned_quantity,
                )
                for line in items_map.get(batch.id, [])
            ],
        )
        for batch in batches
    ]


async def _out(db: AsyncSession, batch: LinenBatch) -> BatchOut:
    return (await _out_many(db, [batch]))[0]


@router.get("/summary", response_model=LaundrySummaryOut)
async def laundry_summary(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    ward_id: uuid.UUID | None = Query(None),
) -> LaundrySummaryOut:
    if ward_id is not None:
        await ensure_ward_in_scope(db, current_db_user, ward_id)
    data = await service.summary(
        db,
        facility_id=current_db_user.facility_id,
        ward_id=ward_id,
        ward_clause=ward_filter(current_db_user),
    )
    return LaundrySummaryOut.model_validate(data)


async def _stock(db: AsyncSession, ward_id: uuid.UUID, facility_id: uuid.UUID) -> WardStockOut:
    ward = await db.get(Ward, ward_id)
    if ward is None or ward.facility_id != facility_id:
        raise HTTPException(404, {"code": "ward_not_found", "message": "Ward not found"})
    return WardStockOut(
        ward_id=ward.id, ward_name=ward.name,
        items=await service.ward_stock(db, facility_id=facility_id, ward_id=ward_id),
    )


@router.get("/wards/{ward_id}/stock", response_model=WardStockOut)
async def ward_stock(
    ward_id: uuid.UUID, current_db_user: CurrentDbUser, db: AsyncSession = Depends(get_db),
) -> WardStockOut:
    await ensure_ward_in_scope(db, current_db_user, ward_id)
    return await _stock(db, ward_id, current_db_user.facility_id)


@router.post(
    "/wards/{ward_id}/stock", response_model=WardStockOut, dependencies=[Depends(require_roles(*_SETS_LEVELS))],
)
async def set_ward_stock(
    ward_id: uuid.UUID,
    payload: ParsSave,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> WardStockOut:
    """Set how much of each listed item the ward should have. Saving the same
    number again says that what was lost has been replaced."""
    endpoint, request_hash = f"POST /laundry/wards/{ward_id}/stock", hash_request_body(payload)
    cached = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if cached is not None:
        return WardStockOut.model_validate(cached.response_body)
    await ensure_ward_in_scope(db, current_db_user, ward_id)
    try:
        await service.set_pars(
            db, facility_id=current_db_user.facility_id, user_id=current_db_user.id, ward_id=ward_id,
            levels={line.item_type: line.par_quantity for line in payload.levels},
        )
    except service.LaundryError as exc:
        raise _refused(exc) from None
    out = await _stock(db, ward_id, current_db_user.facility_id)
    await record_idempotent_response(db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.get("/batches", response_model=list[BatchOut])
async def list_batches(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    status: BatchStatus | None = Query(None),
    open_only: bool = Query(False),
) -> list[BatchOut]:
    stmt = select(LinenBatch).where(LinenBatch.facility_id == current_db_user.facility_id)
    if status:
        stmt = stmt.where(LinenBatch.status == status)
    elif open_only:
        stmt = stmt.where(LinenBatch.status != "returned")
    if (clause := ward_filter(current_db_user)) is not None:
        # Batches with no ward (central linen) belong to no department.
        stmt = stmt.where(LinenBatch.ward_id.in_(select(Ward.id).where(clause)))
    rows = list((await db.execute(stmt.order_by(LinenBatch.collected_at.desc()).limit(200))).scalars().all())
    return await _out_many(db, rows)


@router.post("/batches", status_code=201, response_model=BatchOut)
async def collect_linen(
    payload: BatchCreate,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> BatchOut:
    endpoint, request_hash = "POST /laundry/batches", hash_request_body(payload)
    cached = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if cached is not None:
        return BatchOut.model_validate(cached.response_body)
    await ensure_ward_in_scope(db, current_db_user, payload.ward_id)
    try:
        batch = await service.collect(
            db, facility_id=current_db_user.facility_id, user_id=current_db_user.id,
            items=[(line.item_type, line.quantity) for line in payload.items], ward_id=payload.ward_id,
            bed_id=payload.bed_id, source=payload.source, is_infected=payload.is_infected, notes=payload.notes,
            vendor_name=payload.vendor_name, challan_number=payload.challan_number,
        )
    except service.LaundryError as exc:
        raise _refused(exc) from None
    out = await _out(db, batch)
    await record_idempotent_response(db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.post("/batches/{batch_id}/status", response_model=BatchOut)
async def advance_batch(
    batch_id: uuid.UUID,
    payload: BatchAdvance,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> BatchOut:
    endpoint, request_hash = f"POST /laundry/batches/{batch_id}/status", hash_request_body(payload)
    cached = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if cached is not None:
        return BatchOut.model_validate(cached.response_body)
    try:
        batch = await service.get_scoped(db, batch_id, current_db_user.facility_id, lock=True)
        await ensure_ward_in_scope(db, current_db_user, batch.ward_id)
        counts = {c.item_type: (c.returned, c.condemned) for c in payload.counts or []}
        await service.advance(
            db, batch, to_status=payload.status, user_id=current_db_user.id, notes=payload.notes, counts=counts,
        )
    except service.LaundryError as exc:
        raise _refused(exc) from None
    out = await _out(db, batch)
    await record_idempotent_response(db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.get("/batches/{batch_id}/history", response_model=list[BatchEventOut])
async def batch_history(
    batch_id: uuid.UUID, current_db_user: CurrentDbUser, db: AsyncSession = Depends(get_db),
) -> list[BatchEventOut]:
    try:
        batch = await service.get_scoped(db, batch_id, current_db_user.facility_id)
    except service.LaundryError as exc:
        raise _refused(exc) from None
    await ensure_ward_in_scope(db, current_db_user, batch.ward_id)
    rows = (
        await db.execute(
            select(LinenBatchEvent, User.full_name)
            .join(User, User.id == LinenBatchEvent.changed_by)
            .where(LinenBatchEvent.batch_id == batch_id)
            .order_by(LinenBatchEvent.changed_at)
        )
    ).all()
    return [
        BatchEventOut(from_status=e.from_status, to_status=e.to_status, notes=e.notes, changed_by=name, changed_at=e.changed_at)
        for e, name in rows
    ]
