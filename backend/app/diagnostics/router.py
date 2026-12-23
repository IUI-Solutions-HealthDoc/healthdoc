"""Diagnostics: the hospital's test list, and one register of every test ordered.

The list (pathology tests and imaging studies) is the admin's to keep: each
entry says whether the hospital runs it or sends it to a named partner. Lab
and radiology items copy that when placed (see diagnostics.service
.resolve_processing). The register joins both benches so an administrator can
see in one place what was ordered, for whom, by which doctor, and how much of
it went out of the building.
"""

from __future__ import annotations

import uuid
from collections import Counter
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.idempotency import check_idempotency, hash_request_body, record_idempotent_response
from app.common.patient_brief import patient_briefs
from app.diagnostics import service
from app.diagnostics.models import (
    DIAGNOSTIC_CATEGORIES,
    PROCESSING_SITES,
    RADIOLOGY_MODALITIES,
    DiagnosticTest,
)
from app.orders.models import Order
from app.pathology.models import LabOrderItem
from app.radiology.models import RadiologyOrderItem
from app.users.models import Facility, User

#: Reading the list is harmless and every ordering or bench role needs it.
_VIEW = ("admin", "hod", "doctor", "nurse", "lab_tech", "radiology_tech", "supervisor")
#: The register names patients: the benches, their heads and the administrator.
_REGISTER = ("admin", "hod", "lab_tech", "radiology_tech")
_MAX_DAYS = 92
_MAX_ITEMS = 1000

# Gates are per route, not on the router: a router-level gate ANDed with a
# narrower route gate reads as their union to tests/test_role_boundaries.py.
router = APIRouter(prefix="/diagnostics", tags=["diagnostics"])

Category = Literal[DIAGNOSTIC_CATEGORIES]  # type: ignore[valid-type]
Modality = Literal[RADIOLOGY_MODALITIES]  # type: ignore[valid-type]
ProcessingSite = Literal[PROCESSING_SITES]  # type: ignore[valid-type]


async def _idempotency_key(idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None) -> str:
    if not idempotency_key:
        raise HTTPException(400, {"code": "missing_idempotency_key", "message": "Idempotency-Key header is required"})
    return idempotency_key


def _refused(exc: service.DiagnosticsError) -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message})


class TestCreate(BaseModel):
    code: str = Field(min_length=1, max_length=30, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
    name: str = Field(min_length=1, max_length=160)
    category: Category
    modality: Modality | None = None
    sample_type: str | None = Field(default=None, max_length=50)
    processing: ProcessingSite = "in_house"
    partner_lab: str | None = Field(default=None, max_length=160)
    turnaround_hours: int | None = Field(default=None, ge=1, le=720)
    # Decimal string on the wire, never a float (CLAUDE.md conventions).
    price: Decimal | None = Field(default=None, ge=0, max_digits=10, decimal_places=2)
    is_active: bool = True


class TestUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=160)
    sample_type: str | None = Field(default=None, max_length=50)
    processing: ProcessingSite | None = None
    partner_lab: str | None = Field(default=None, max_length=160)
    turnaround_hours: int | None = Field(default=None, ge=1, le=720)
    price: Decimal | None = Field(default=None, ge=0, max_digits=10, decimal_places=2)
    is_active: bool | None = None


class TestOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    code: str
    name: str
    category: str
    modality: str | None
    sample_type: str | None
    processing: str
    partner_lab: str | None
    turnaround_hours: int | None
    price: str | None = None
    is_active: bool

    @classmethod
    def of(cls, row: DiagnosticTest) -> TestOut:
        fields = {name: getattr(row, name) for name in cls.model_fields if name != "price"}
        return cls(**fields, price=None if row.price is None else f"{row.price:.2f}")


class RegisterItem(BaseModel):
    item_id: uuid.UUID
    category: str
    test_name: str
    modality: str | None
    accession_number: str
    status: str
    processing: str
    partner_lab: str | None
    priority: str
    ordered_at: datetime
    ordered_by_name: str | None
    patient_id: uuid.UUID
    patient_name: str | None
    patient_uhid: str | None


class RegisterSummary(BaseModel):
    total: int
    in_house: int
    outsourced: int
    pending: int
    completed: int
    by_category: dict[str, int]
    by_modality: dict[str, int]
    by_partner: dict[str, int]


class RegisterOut(BaseModel):
    date_from: date
    date_to: date
    summary: RegisterSummary
    items: list[RegisterItem]
    truncated: bool


@router.get("/tests", response_model=list[TestOut], dependencies=[Depends(require_roles(*_VIEW))])
async def list_tests(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    category: Category | None = Query(None),
    include_inactive: bool = Query(False),
) -> list[TestOut]:
    stmt = select(DiagnosticTest).where(DiagnosticTest.facility_id == current_db_user.facility_id)
    if category:
        stmt = stmt.where(DiagnosticTest.category == category)
    if not include_inactive:
        stmt = stmt.where(DiagnosticTest.is_active.is_(True))
    rows = (await db.execute(stmt.order_by(DiagnosticTest.category, DiagnosticTest.name))).scalars().all()
    return [TestOut.of(row) for row in rows]


@router.post("/tests", status_code=201, response_model=TestOut, dependencies=[Depends(require_roles("admin"))])
async def create_test(
    payload: TestCreate,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> TestOut:
    endpoint, request_hash = "POST /diagnostics/tests", hash_request_body(payload)
    cached = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if cached is not None:
        return TestOut.model_validate(cached.response_body)
    try:
        row = await service.create_test(
            db, facility_id=current_db_user.facility_id, user_id=current_db_user.id, **payload.model_dump()
        )
    except service.DiagnosticsError as exc:
        raise _refused(exc) from None
    out = TestOut.of(row)
    await record_idempotent_response(db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.patch("/tests/{test_id}", response_model=TestOut, dependencies=[Depends(require_roles("admin"))])
async def update_test(
    test_id: uuid.UUID,
    payload: TestUpdate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> TestOut:
    # A PATCH that sets the same fields twice leaves the same row: idempotent by shape.
    try:
        row = await service.get_scoped(db, test_id, current_db_user.facility_id)
        row = await service.update_test(
            db, row, user_id=current_db_user.id, changes=payload.model_dump(exclude_unset=True)
        )
    except service.DiagnosticsError as exc:
        raise _refused(exc) from None
    return TestOut.of(row)


_DONE = {"completed", "verified", "released", "reported", "cancelled"}


@router.get("/register", response_model=RegisterOut, dependencies=[Depends(require_roles(*_REGISTER))])
async def diagnostic_register(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    date_from: date | None = Query(None),
    date_to: date | None = Query(None),
    category: Category | None = Query(None),
    processing: ProcessingSite | None = Query(None),
) -> RegisterOut:
    facility = await db.get(Facility, current_db_user.facility_id)
    tz = facility.timezone if facility else "Asia/Kolkata"
    today = datetime.now(service.ZoneInfo(tz)).date()
    date_to = date_to or today
    date_from = date_from or date_to
    if date_from > date_to:
        raise HTTPException(422, {"code": "bad_range", "message": "Start date must be on or before end date."})
    if (date_to - date_from) > timedelta(days=_MAX_DAYS):
        raise HTTPException(422, {"code": "range_too_long", "message": f"At most {_MAX_DAYS} days at a time"})
    start, end = service.day_bounds(date_from, date_to, tz)

    def _scope(stmt, item):
        stmt = stmt.join(Order, Order.id == item.order_id).where(
            Order.facility_id == current_db_user.facility_id, Order.ordered_at >= start, Order.ordered_at < end,
        )
        if processing:
            stmt = stmt.where(item.processing == processing)
        return stmt

    rows: list[tuple] = []
    if category in (None, "pathology"):
        lab = (await db.execute(
            _scope(select(LabOrderItem, Order), LabOrderItem).order_by(Order.ordered_at.desc()).limit(_MAX_ITEMS + 1)
        )).all()
        rows += [("pathology", item, order) for item, order in lab]
    if category in (None, "radiology"):
        rad = (await db.execute(
            _scope(select(RadiologyOrderItem, Order), RadiologyOrderItem)
            .order_by(Order.ordered_at.desc()).limit(_MAX_ITEMS + 1)
        )).all()
        rows += [("radiology", item, order) for item, order in rad]
    rows.sort(key=lambda r: r[2].ordered_at, reverse=True)

    summary = RegisterSummary(
        total=len(rows), in_house=0, outsourced=0, pending=0, completed=0,
        by_category={}, by_modality={}, by_partner={},
    )
    by_category, by_modality, by_partner = Counter(), Counter(), Counter()
    for cat, item, _order in rows:
        if item.processing == "outsourced":
            summary.outsourced += 1
            by_partner[item.partner_lab or "?"] += 1
        else:
            summary.in_house += 1
        if item.status in _DONE:
            summary.completed += 1
        else:
            summary.pending += 1
        by_category[cat] += 1
        if cat == "radiology":
            by_modality[item.modality] += 1
    summary.by_category, summary.by_modality, summary.by_partner = (
        dict(by_category), dict(by_modality), dict(by_partner)
    )

    truncated = len(rows) > _MAX_ITEMS
    rows = rows[:_MAX_ITEMS]
    briefs = await patient_briefs(db, (o.patient_id for _, _, o in rows), current_db_user.facility_id)
    doctor_ids = {o.created_by for _, _, o in rows if o.created_by}
    doctors = dict((await db.execute(select(User.id, User.full_name).where(User.id.in_(doctor_ids)))).all()) if doctor_ids else {}

    items = []
    for cat, item, order in rows:
        brief = briefs.get(order.patient_id)
        items.append(RegisterItem(
            item_id=item.id, category=cat,
            test_name=item.test_name if cat == "pathology" else item.scan_type,
            modality=None if cat == "pathology" else item.modality,
            accession_number=item.accession_number, status=item.status,
            processing=item.processing, partner_lab=item.partner_lab, priority=order.priority,
            ordered_at=order.ordered_at, ordered_by_name=doctors.get(order.created_by),
            patient_id=order.patient_id,
            patient_name=brief.patient_name if brief else None,
            patient_uhid=brief.patient_uhid if brief else None,
        ))
    return RegisterOut(date_from=date_from, date_to=date_to, summary=summary, items=items, truncated=truncated)
