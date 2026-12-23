"""Equipment register rules.

Kept small on purpose: what matters to a hospital and to the control room is
that a status change is recorded with a reason, by a named person, and that a
retired machine stays retired.
"""

from __future__ import annotations

import re
import uuid
from datetime import UTC, date, datetime

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.equipment.models import Equipment, EquipmentStatusEvent

#: Not usable now. The control room counts these as "not working".
NOT_WORKING = ("down", "maintenance")
_HAS_LETTER_RE = re.compile(r"[A-Za-z\u0900-\u097F]")


class EquipmentError(ValueError):
    def __init__(self, code: str, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


async def get_scoped(db: AsyncSession, equipment_id: uuid.UUID, facility_id: uuid.UUID, *, lock: bool = False) -> Equipment:
    stmt = select(Equipment).where(Equipment.id == equipment_id, Equipment.facility_id == facility_id)
    if lock:
        stmt = stmt.with_for_update()
    equipment = (await db.execute(stmt)).scalar_one_or_none()
    if equipment is None:
        # 404, never 403: another facility's machine does not exist for this caller.
        raise EquipmentError("equipment_not_found", "Equipment not found", 404)
    return equipment


async def register(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, name: str, category: str,
    location: str | None, asset_tag: str | None, is_critical: bool, department_id: uuid.UUID | None = None,
    serial_number: str | None = None, manufacturer: str | None = None, vendor_name: str | None = None,
    amc_expiry_date: date | None = None, pm_interval_days: int | None = None,
    next_pm_due_at: date | None = None, next_calibration_due_at: date | None = None,
) -> Equipment:
    clean_name = (name or "").strip()
    if not clean_name:
        raise EquipmentError("name_required", "Enter a valid equipment name", 422)
    clean_location = (location or "").strip() or None
    if clean_location is not None and not _HAS_LETTER_RE.search(clean_location):
        raise EquipmentError(
            "invalid_location",
            "Location must name a ward, room, or area (not numbers only)",
            422,
        )
    # One physical tag, whatever case it is typed in: XR-01 was refused but
    # xr-01 registered a second machine under it (QA 16 Oct 2026).
    tag = asset_tag.strip().upper() if asset_tag and asset_tag.strip() else None
    if tag is not None:
        clash = await db.execute(
            select(Equipment.id).where(Equipment.facility_id == facility_id, func.upper(Equipment.asset_tag) == tag)
        )
        if clash.first() is not None:
            raise EquipmentError("asset_tag_in_use", f"Asset tag {tag} is already registered here")
    if department_id is not None:
        from app.departments.models import Department

        department = await db.get(Department, department_id)
        if department is None or department.facility_id != facility_id:
            raise EquipmentError("department_not_found", "Department not found", 404)
    now = datetime.now(UTC)
    equipment = Equipment(
        id=uuid.uuid4(), facility_id=facility_id, name=clean_name, category=category,
        location=clean_location, asset_tag=tag, is_critical=is_critical,
        status="working", status_since=now, created_by=user_id,
        department_id=department_id,
        serial_number=(serial_number or "").strip() or None,
        manufacturer=(manufacturer or "").strip() or None,
        vendor_name=(vendor_name or "").strip() or None,
        amc_expiry_date=amc_expiry_date,
        pm_interval_days=pm_interval_days,
        next_pm_due_at=next_pm_due_at,
        next_calibration_due_at=next_calibration_due_at,
    )
    db.add(equipment)
    db.add(EquipmentStatusEvent(
        id=uuid.uuid4(), equipment_id=equipment.id, facility_id=facility_id, from_status=None,
        to_status="working", reason="registered", changed_by=user_id, changed_at=now,
    ))
    await db.flush()
    return equipment


async def change_status(
    db: AsyncSession, equipment: Equipment, *, to_status: str, reason: str | None, user_id: uuid.UUID,
) -> Equipment:
    reason = (reason or "").strip() or None
    if equipment.status == "retired":
        raise EquipmentError("equipment_retired", "A retired machine cannot change status")
    if to_status == equipment.status:
        raise EquipmentError("status_unchanged", f"Already {to_status}")
    if reason is None:
        # Every status transition (including returning to working) carries an
        # audit reason so engineers and the control room can see what changed.
        raise EquipmentError("reason_required", "Provide a reason for this status change", 422)
    now = datetime.now(UTC)
    db.add(EquipmentStatusEvent(
        id=uuid.uuid4(), equipment_id=equipment.id, facility_id=equipment.facility_id,
        from_status=equipment.status, to_status=to_status, reason=reason, changed_by=user_id, changed_at=now,
    ))
    equipment.status, equipment.status_since, equipment.status_reason = to_status, now, reason
    await db.flush()
    return equipment
