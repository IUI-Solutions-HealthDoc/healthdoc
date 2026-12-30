"""Public bed and blood availability, no login (the /availability page).

Built from the control room's 15-minute captures, for facilities whose owner
has turned publish_availability on. Counts only: free beds per ward and units
of blood per group that could be issued now. Nothing here names a patient or a
member of staff, and nothing reads a clinical table on request, so a busy
public page costs the hospitals nothing.
"""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import and_, case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.db import get_db
from app.inventory.models import InventoryBatch, InventoryItem, StockLocation
from app.monitor import service as monitor
from app.monitor.models import FacilityPulse
from app.users.models import Facility

router = APIRouter(prefix="/public", tags=["public"])

#: A state's listing is bounded; a public endpoint must not return the world.
FACILITY_LIMIT = 300


class WardAvailability(BaseModel):
    ward: str
    free: int
    beds: int


class FacilityAvailability(BaseModel):
    facility_id: uuid.UUID
    name: str
    district: str | None
    facility_type: str | None
    updated_at: datetime | None
    #: True when the last capture is older than the control room's not-reporting window.
    stale: bool
    beds_free: int | None
    beds_total: int | None
    wards: list[WardAvailability]
    blood: dict[str, int]


class AvailabilityOut(BaseModel):
    state_code: str
    district: str | None
    generated_at: datetime
    facilities: list[FacilityAvailability]
    note: str = (
        "Counts are updated every 15 minutes and may have changed. Call the hospital before travelling."
    )


@router.get("/availability/states", response_model=list[str])
async def public_availability_states(db: AsyncSession = Depends(get_db)) -> list[str]:
    """States that have at least one hospital publishing availability.

    The page opened on a hard-coded state (BR) while the hospital was in DL,
    and showed nothing (QA 16 Oct 2026); it now offers only states with data.
    """
    rows = (
        await db.execute(
            select(Facility.state_code)
            .where(Facility.is_active.is_(True), Facility.publish_availability.is_(True), Facility.state_code.isnot(None))
            .distinct()
            .order_by(Facility.state_code)
        )
    ).scalars().all()
    return [code.upper() for code in rows if code]


@router.get("/availability", response_model=AvailabilityOut)
async def public_availability(
    db: AsyncSession = Depends(get_db),
    state: str = Query(min_length=2, max_length=5, pattern=r"^[A-Za-z]{2,5}$"),
    district: str | None = Query(None, max_length=100),
) -> AvailabilityOut:
    now = monitor.utcnow()
    state_code = state.upper()
    latest = (
        select(FacilityPulse.facility_id, func.max(FacilityPulse.captured_at).label("at"))
        .where(FacilityPulse.captured_at >= now - timedelta(days=1))
        .group_by(FacilityPulse.facility_id)
        .subquery()
    )
    filters = [Facility.is_active.is_(True), Facility.publish_availability.is_(True), Facility.state_code == state_code]
    if district:
        filters.append(func.lower(func.trim(Facility.district)) == district.strip().lower())
    rows = (
        await db.execute(
            select(Facility, FacilityPulse)
            .outerjoin(latest, latest.c.facility_id == Facility.id)
            .outerjoin(
                FacilityPulse,
                and_(FacilityPulse.facility_id == Facility.id, FacilityPulse.captured_at == latest.c.at),
            )
            .where(*filters)
            .order_by(Facility.district, Facility.name)
            .limit(FACILITY_LIMIT)
        )
    ).all()
    out = []
    for facility, pulse in rows:
        detail = (pulse.detail or {}) if pulse is not None else {}
        wards = [
            WardAvailability(ward=w["ward"], free=w["free"], beds=w["beds"]) for w in detail.get("wards", [])
        ]
        out.append(
            FacilityAvailability(
                facility_id=facility.id,
                name=facility.name,
                district=facility.district,
                facility_type=facility.facility_type,
                updated_at=pulse.captured_at if pulse is not None else None,
                stale=pulse is None or now - pulse.captured_at > monitor.STALE_AFTER,
                beds_free=max(pulse.beds_total - pulse.admitted_now, 0) if pulse is not None else None,
                beds_total=pulse.beds_total if pulse is not None else None,
                wards=wards,
                blood=detail.get("blood", {}),
            )
        )
    return AvailabilityOut(state_code=state_code, district=district, generated_at=now, facilities=out)


# ------------------------------------------------------------------ pharmacy stock (QR at the counter)

#: Bounded like the facility listing: a public endpoint must not return the world.
STOCK_ITEM_LIMIT = 3000


class StockItemOut(BaseModel):
    name: str
    form: str | None
    available: int
    #: "in_stock", "low" (below the reorder level) or "out".
    status: str
    nearest_expiry: date | None
    mrp: Decimal | None


class PharmacyStockOut(BaseModel):
    facility_id: uuid.UUID
    name: str
    name_hi: str | None = None
    district: str | None
    generated_at: datetime
    items: list[StockItemOut]
    in_stock: int
    low: int
    out: int
    note: str = "Stock changes through the day. Ask at the pharmacy counter before relying on it."


@router.get("/pharmacy-stock/{facility_id}", response_model=PharmacyStockOut)
async def public_pharmacy_stock(facility_id: uuid.UUID, db: AsyncSession = Depends(get_db)) -> PharmacyStockOut:
    """What the facility's pharmacy can dispense now, for the QR code at its counter.

    Only for a facility whose owner turned publish_pharmacy_stock on; any other
    id is 404, the same as one that does not exist. Medicine names, usable
    quantity, nearest expiry and MRP: no patient, prescriber or purchase price.

    Controlled medicines are left out altogether. Telling the public that a
    hospital stocks narcotics or psychotropics, even without a quantity,
    invites theft and diversion.
    """
    facility = await db.get(Facility, facility_id)
    if facility is None or not facility.is_active or not facility.publish_pharmacy_stock:
        raise HTTPException(404, {"code": "not_published", "message": "This pharmacy does not publish its stock."})
    today = datetime.now(ZoneInfo(facility.timezone)).date()
    # Expired stock cannot be dispensed, so it is neither available nor the "nearest expiry".
    live = InventoryBatch.expiry_date >= today
    usable = case((live, InventoryBatch.quantity - InventoryBatch.reserved_quantity), else_=0)
    rows = (
        await db.execute(
            select(
                InventoryItem.name,
                InventoryItem.form,
                InventoryItem.reorder_level,
                func.coalesce(func.sum(usable), 0),
                func.min(case((and_(live, InventoryBatch.quantity > InventoryBatch.reserved_quantity),
                               InventoryBatch.expiry_date))),
                func.max(InventoryBatch.issue_rate_mrp),
            )
            .join(InventoryBatch, InventoryBatch.item_id == InventoryItem.id)
            .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id)
            .where(
                StockLocation.facility_id == facility.id,
                StockLocation.location_type == "pharmacy",
                InventoryItem.is_active.is_(True),
                InventoryItem.is_controlled_drug.is_(False),
            )
            .group_by(InventoryItem.id, InventoryItem.name, InventoryItem.form, InventoryItem.reorder_level)
            .order_by(InventoryItem.name)
            .limit(STOCK_ITEM_LIMIT)
        )
    ).all()
    items = []
    for name, form, reorder, available, expiry, mrp in rows:
        qty = int(available or 0)
        status = "out" if qty <= 0 else "low" if reorder and qty < reorder else "in_stock"
        items.append(StockItemOut(name=name, form=form, available=max(qty, 0), status=status,
                                  nearest_expiry=expiry, mrp=mrp))
    return PharmacyStockOut(
        facility_id=facility.id, name=facility.name, name_hi=facility.name_hi, district=facility.district, generated_at=datetime.now(UTC),
        items=items, in_stock=sum(i.status == "in_stock" for i in items), low=sum(i.status == "low" for i in items),
        out=sum(i.status == "out" for i in items),
    )
