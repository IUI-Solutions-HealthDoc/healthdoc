"""Diagnostic test list rules and the reads built on it."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.diagnostics.models import DiagnosticTest


class DiagnosticsError(ValueError):
    def __init__(self, code: str, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


@dataclass(frozen=True)
class Processing:
    processing: str
    partner_lab: str | None


IN_HOUSE = Processing("in_house", None)


def _clean(value: str | None) -> str | None:
    return value.strip() if value and value.strip() else None


def _check_shape(*, category: str, modality: str | None, processing: str, partner_lab: str | None) -> None:
    if category == "radiology" and not modality:
        raise DiagnosticsError("modality_required", "An imaging study needs its modality (X-ray, ultrasound, CT…)", 422)
    if category == "pathology" and modality:
        raise DiagnosticsError("modality_not_allowed", "A pathology test has no imaging modality", 422)
    if processing == "outsourced" and not partner_lab:
        raise DiagnosticsError("partner_required", "Name the partner lab or centre an outsourced test goes to", 422)


async def get_scoped(db: AsyncSession, test_id: uuid.UUID, facility_id: uuid.UUID) -> DiagnosticTest:
    row = (await db.execute(
        select(DiagnosticTest).where(DiagnosticTest.id == test_id, DiagnosticTest.facility_id == facility_id)
        .with_for_update()
    )).scalar_one_or_none()
    if row is None:
        # 404, never 403: another facility's list does not exist for this caller.
        raise DiagnosticsError("test_not_found", "Test not found", 404)
    return row


async def create_test(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, code: str, name: str, category: str,
    modality: str | None, sample_type: str | None, processing: str, partner_lab: str | None,
    turnaround_hours: int | None, price: Decimal | None, is_active: bool = True,
) -> DiagnosticTest:
    code = code.strip().upper()
    partner_lab = _clean(partner_lab) if processing == "outsourced" else None
    if category == "radiology":
        sample_type = None
    _check_shape(category=category, modality=modality, processing=processing, partner_lab=partner_lab)
    clash = await db.execute(
        select(DiagnosticTest.id).where(DiagnosticTest.facility_id == facility_id, DiagnosticTest.code == code)
    )
    if clash.first() is not None:
        raise DiagnosticsError("duplicate_code", f"Test code {code} is already on the list")
    row = DiagnosticTest(
        id=uuid.uuid4(), facility_id=facility_id, code=code, name=name.strip(), category=category,
        modality=modality if category == "radiology" else None, sample_type=sample_type, processing=processing,
        partner_lab=partner_lab, turnaround_hours=turnaround_hours, price=price, is_active=is_active,
        created_by=user_id,
    )
    db.add(row)
    await db.flush()
    return row


async def update_test(db: AsyncSession, row: DiagnosticTest, *, user_id: uuid.UUID, changes: dict) -> DiagnosticTest:
    for field in ("name", "sample_type", "partner_lab"):
        if field in changes:
            changes[field] = _clean(changes[field])
    if "name" in changes and not changes["name"]:
        raise DiagnosticsError("name_required", "A test needs a name", 422)
    for field, value in changes.items():
        setattr(row, field, value)
    if row.processing == "in_house":
        row.partner_lab = None
    _check_shape(category=row.category, modality=row.modality, processing=row.processing, partner_lab=row.partner_lab)
    row.updated_by = user_id
    await db.flush()
    return row


async def resolve_processing(
    db: AsyncSession, facility_id: uuid.UUID, *, category: str, code: str | None = None, name: str | None = None,
) -> Processing:
    """Where a newly placed item will be done, from the hospital's list.

    Matched on the code first, then on the exact name (case-insensitive) for a
    study typed by name. A test not on the list is in-house: that is what every
    item was before the list existed, and the bench can still send it out.
    """
    stmt = select(DiagnosticTest).where(
        DiagnosticTest.facility_id == facility_id, DiagnosticTest.category == category,
    )
    row = None
    if code and code.strip():
        row = (await db.execute(stmt.where(DiagnosticTest.code == code.strip().upper()))).scalars().first()
    if row is None and name and name.strip():
        row = (await db.execute(
            stmt.where(func.lower(DiagnosticTest.name) == name.strip().lower())
        )).scalars().first()
    if row is None:
        return IN_HOUSE
    return Processing(row.processing, row.partner_lab)


def day_bounds(day_from: date, day_to: date, tz: str) -> tuple[datetime, datetime]:
    """[start of day_from, start of the day after day_to) in the facility's zone."""
    zone = ZoneInfo(tz or "Asia/Kolkata")
    return (
        datetime.combine(day_from, time.min, tzinfo=zone),
        datetime.combine(day_to + timedelta(days=1), time.min, tzinfo=zone),
    )
