"""Equipment register: what machines a facility has and whether they work.

Admins register machines. Anyone who works with them (doctor, nurse, lab and
radiology technicians, HOD, admin) can report one down or back in service, with
a reason; every change is kept. The control room reads the counts.
"""

from __future__ import annotations

import re
import uuid
from datetime import UTC, date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.idempotency import check_idempotency, hash_request_body, record_idempotent_response
from app.equipment import service
from app.equipment.models import (
    EQUIPMENT_CATEGORIES,
    EQUIPMENT_STATUSES,
    Equipment,
    EquipmentStatusEvent,
)
from app.users.models import User
from app.wards.scope import department_filter

_VIEW = ("admin", "hod", "doctor", "nurse", "lab_tech", "radiology_tech", "supervisor")
_REPORT = ("admin", "hod", "doctor", "nurse", "lab_tech", "radiology_tech")

router = APIRouter(prefix="/equipment", tags=["equipment"], dependencies=[Depends(require_roles(*_VIEW))])

Category = Literal[EQUIPMENT_CATEGORIES]  # type: ignore[valid-type]
Status = Literal[EQUIPMENT_STATUSES]  # type: ignore[valid-type]


async def _idempotency_key(idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None) -> str:
    if not idempotency_key:
        raise HTTPException(400, {"code": "missing_idempotency_key", "message": "Idempotency-Key header is required"})
    return idempotency_key


_HAS_LETTER_RE = re.compile(r"[A-Za-z\u0900-\u097F]")


class EquipmentCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    category: Category
    location: str | None = Field(default=None, max_length=120)
    asset_tag: str | None = Field(default=None, max_length=60)
    is_critical: bool = False
    department_id: uuid.UUID | None = None
    serial_number: str | None = Field(default=None, max_length=100)
    manufacturer: str | None = Field(default=None, max_length=120)
    vendor_name: str | None = Field(default=None, max_length=120)
    amc_expiry_date: date | None = None
    pm_interval_days: int | None = Field(default=None, ge=1, le=3650)
    next_pm_due_at: date | None = None
    next_calibration_due_at: date | None = None

    @field_validator("name")
    @classmethod
    def _name_non_blank(cls, value: str) -> str:
        clean = value.strip()
        if not clean:
            raise ValueError("Equipment name must not be blank")
        return clean

    @field_validator("location")
    @classmethod
    def _location_not_numeric_only(cls, value: str | None) -> str | None:
        if value is None:
            return None
        clean = value.strip()
        if not clean:
            return None
        if not _HAS_LETTER_RE.search(clean):
            raise ValueError("Location must name a ward, room, or area (not numbers only)")
        return clean


class EquipmentDepartmentChange(BaseModel):
    department_id: uuid.UUID | None = None


class StatusChange(BaseModel):
    status: Status
    reason: str | None = Field(default=None, max_length=500)


class EquipmentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    category: str
    location: str | None
    asset_tag: str | None
    is_critical: bool
    department_id: uuid.UUID | None = None
    serial_number: str | None = None
    manufacturer: str | None = None
    vendor_name: str | None = None
    amc_expiry_date: date | None = None
    pm_interval_days: int | None = None
    next_pm_due_at: date | None = None
    next_calibration_due_at: date | None = None
    pm_overdue: bool = False
    calibration_overdue: bool = False
    status: str
    status_since: datetime
    status_reason: str | None
    # The latest service record for this machine, so the card says when it was
    # last serviced (QA 17 Oct 2026: "equipment block is not updated").
    last_service_at: datetime | None = None
    last_service_type: str | None = None


class StatusEventOut(BaseModel):
    from_status: str | None
    to_status: str
    reason: str | None
    changed_by: str
    changed_at: datetime


def _ensure_in_department(user, equipment: Equipment) -> None:
    """An HOD acts only on their department's machines; anything else is 404."""
    if department_filter(user, Equipment.department_id) is None:
        return
    if user.department_id is None or equipment.department_id != user.department_id:
        raise service.EquipmentError("equipment_not_found", "Equipment not found", 404)


def _refused(exc: service.EquipmentError) -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message})


@router.get("", response_model=list[EquipmentOut])
async def list_equipment(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    status: Status | None = Query(None),
) -> list[EquipmentOut]:
    stmt = select(Equipment).where(Equipment.facility_id == current_db_user.facility_id)
    if status:
        stmt = stmt.where(Equipment.status == status)
    if (clause := department_filter(current_db_user, Equipment.department_id)) is not None:
        stmt = stmt.where(clause)
    rows = (await db.execute(stmt.order_by(Equipment.status != "down", Equipment.name))).scalars().all()
    return await _with_last_service(db, current_db_user.facility_id, rows)


async def _with_last_service(db: AsyncSession, facility_id: uuid.UUID, rows) -> list[EquipmentOut]:
    from app.departments.models import Department
    from app.maintenance.models import MachineMaintenanceLog

    if not rows:
        return []

    eq_ids = [r.id for r in rows]
    machine_keys = {
        k
        for r in rows
        for k in ((r.asset_tag or "").strip().upper(), r.name.strip().upper())
        if k
    }

    # Fetch only the latest maintenance log per matching equipment/machine via SQL
    # grouped max subquery rather than scanning the entire maintenance history.
    match_predicates = [MachineMaintenanceLog.equipment_id.in_(eq_ids)]
    if machine_keys:
        match_predicates.append(func.upper(MachineMaintenanceLog.machine_id).in_(machine_keys))

    latest_subq = (
        select(
            MachineMaintenanceLog.equipment_id.label("eq_id"),
            func.upper(MachineMaintenanceLog.machine_id).label("m_key"),
            func.max(MachineMaintenanceLog.performed_at).label("max_performed_at"),
        )
        .join(Department, Department.id == MachineMaintenanceLog.department_id)
        .where(Department.facility_id == facility_id, or_(*match_predicates))
        .group_by(MachineMaintenanceLog.equipment_id, func.upper(MachineMaintenanceLog.machine_id))
        .subquery()
    )
    matched_logs = (
        await db.execute(
            select(
                MachineMaintenanceLog.equipment_id,
                MachineMaintenanceLog.machine_id,
                MachineMaintenanceLog.performed_at,
                MachineMaintenanceLog.maintenance_type,
            )
            .join(Department, Department.id == MachineMaintenanceLog.department_id)
            .join(
                latest_subq,
                and_(
                    MachineMaintenanceLog.performed_at == latest_subq.c.max_performed_at,
                    func.upper(MachineMaintenanceLog.machine_id) == latest_subq.c.m_key,
                ),
            )
            .where(Department.facility_id == facility_id)
        )
    ).all()

    by_eq_id: dict[uuid.UUID, tuple[datetime, str]] = {}
    by_key: dict[str, tuple[datetime, str]] = {}
    for eq_id, m_id, performed_at, kind in matched_logs:
        if eq_id is not None:
            prev = by_eq_id.get(eq_id)
            if prev is None or performed_at >= prev[0]:
                by_eq_id[eq_id] = (performed_at, kind)
        k = (m_id or "").strip().upper()
        if k:
            prev_k = by_key.get(k)
            if prev_k is None or performed_at >= prev_k[0]:
                by_key[k] = (performed_at, kind)

    today = datetime.now(UTC).date()
    out = []
    for row in rows:
        key = (row.asset_tag or row.name).strip().upper()
        found = (
            by_eq_id.get(row.id)
            or by_key.get(key)
            or by_key.get(row.name.strip().upper())
        )
        is_active_machine = row.status != "retired"
        out.append(
            EquipmentOut.model_validate(row).model_copy(
                update={
                    "last_service_at": found[0] if found else None,
                    "last_service_type": found[1] if found else None,
                    "pm_overdue": bool(
                        is_active_machine and row.next_pm_due_at and row.next_pm_due_at < today
                    ),
                    "calibration_overdue": bool(
                        is_active_machine
                        and row.next_calibration_due_at
                        and row.next_calibration_due_at < today
                    ),
                }
            )
        )
    return out


@router.post("", status_code=201, response_model=EquipmentOut, dependencies=[Depends(require_roles("admin"))])
async def register_equipment(
    payload: EquipmentCreate,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> EquipmentOut:
    endpoint, request_hash = "POST /equipment", hash_request_body(payload)
    cached = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if cached is not None:
        return EquipmentOut.model_validate(cached.response_body)
    try:
        equipment = await service.register(
            db, facility_id=current_db_user.facility_id, user_id=current_db_user.id, **payload.model_dump()
        )
    except service.EquipmentError as exc:
        raise _refused(exc) from None
    out = EquipmentOut.model_validate(equipment)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), current_db_user.id
    )
    return out


@router.post("/{equipment_id}/status", response_model=EquipmentOut, dependencies=[Depends(require_roles(*_REPORT))])
async def change_equipment_status(
    equipment_id: uuid.UUID,
    payload: StatusChange,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> EquipmentOut:
    endpoint, request_hash = f"POST /equipment/{equipment_id}/status", hash_request_body(payload)
    cached = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if cached is not None:
        return EquipmentOut.model_validate(cached.response_body)
    if payload.status == "retired" and "admin" not in current_db_user.roles:
        raise HTTPException(403, {"code": "admin_only", "message": "Only an admin retires a machine"})
    try:
        equipment = await service.get_scoped(db, equipment_id, current_db_user.facility_id, lock=True)
        _ensure_in_department(current_db_user, equipment)
        await service.change_status(
            db, equipment, to_status=payload.status, reason=payload.reason, user_id=current_db_user.id
        )
    except service.EquipmentError as exc:
        raise _refused(exc) from None
    out = EquipmentOut.model_validate(equipment)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id
    )
    return out


@router.get("/{equipment_id}/history", response_model=list[StatusEventOut])
async def equipment_history(
    equipment_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> list[StatusEventOut]:
    try:
        equipment = await service.get_scoped(db, equipment_id, current_db_user.facility_id)
        _ensure_in_department(current_db_user, equipment)
    except service.EquipmentError as exc:
        raise _refused(exc) from None
    rows = (
        await db.execute(
            select(EquipmentStatusEvent, User.full_name)
            .join(User, User.id == EquipmentStatusEvent.changed_by)
            .where(EquipmentStatusEvent.equipment_id == equipment_id)
            .order_by(EquipmentStatusEvent.changed_at.desc())
            .limit(100)
        )
    ).all()
    return [
        StatusEventOut(
            from_status=e.from_status, to_status=e.to_status, reason=e.reason, changed_by=name, changed_at=e.changed_at
        )
        for e, name in rows
    ]


@router.patch("/{equipment_id}/department", response_model=EquipmentOut, dependencies=[Depends(require_roles("admin"))])
async def set_equipment_department(
    equipment_id: uuid.UUID,
    payload: EquipmentDepartmentChange,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> EquipmentOut:
    """Assign a machine to a department (or clear it). Idempotent by value."""
    from app.departments.models import Department

    try:
        equipment = await service.get_scoped(db, equipment_id, current_db_user.facility_id, lock=True)
    except service.EquipmentError as exc:
        raise _refused(exc) from None
    if payload.department_id is not None:
        department = await db.get(Department, payload.department_id)
        if department is None or department.facility_id != current_db_user.facility_id:
            raise HTTPException(404, {"code": "department_not_found", "message": "Department not found"})
    equipment.department_id = payload.department_id
    await db.flush()
    return (await _with_last_service(db, current_db_user.facility_id, [equipment]))[0]
