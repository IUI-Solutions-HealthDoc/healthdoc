"""Facility-safe append and read operations for maintenance evidence."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import write_audit_log
from app.common.search import escape_like
from app.departments.models import Department
from app.equipment import service as equipment_service
from app.maintenance.models import MachineMaintenanceLog
from app.maintenance.schemas import MaintenanceLogCreate


class DepartmentNotFound(Exception):
    pass


class MaintenanceLogNotFound(Exception):
    pass


class MaintenanceRefused(Exception):
    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message


async def _registered_machine(
    db: AsyncSession,
    facility_id: uuid.UUID,
    machine: str,
    equipment_id: uuid.UUID | None = None,
) -> tuple[str, object | None]:
    """Return `(canonical_machine_id, Equipment | None)`.

    Once a facility registers equipment, a record must reference one of its
    machines (by `equipment_id`, `asset_tag`, or `name`, case-insensitive).
    """
    from app.equipment.models import Equipment

    if equipment_id is not None:
        item = (
            await db.execute(
                select(Equipment).where(
                    Equipment.id == equipment_id,
                    Equipment.facility_id == facility_id,
                )
            )
        ).scalar_one_or_none()
        if item is None:
            raise MaintenanceRefused(
                "machine_not_registered",
                "This machine is not in the equipment register. Choose a registered machine, or ask an administrator to register it under Equipment.",
            )
        if item.status == "retired":
            raise MaintenanceRefused("machine_retired", f"{item.name} is retired. Service is not recorded on a retired machine.")
        return (item.asset_tag or item.name).strip().upper(), item

    registered = (
        await db.execute(select(Equipment).where(Equipment.facility_id == facility_id))
    ).scalars().all()
    if not registered:
        return machine.strip().upper(), None
    wanted = machine.strip().upper()
    for item in registered:
        if (item.asset_tag or "").upper() == wanted or item.name.strip().upper() == wanted:
            if item.status == "retired":
                raise MaintenanceRefused("machine_retired", f"{item.name} is retired. Service is not recorded on a retired machine.")
            return (item.asset_tag or item.name).strip().upper(), item
    raise MaintenanceRefused(
        "machine_not_registered",
        "This machine is not in the equipment register. Choose a registered machine, or ask an administrator to register it under Equipment.",
    )


async def create_maintenance_log(
    db: AsyncSession,
    *,
    payload: MaintenanceLogCreate,
    facility_id: uuid.UUID,
    actor_id: uuid.UUID,
    enforce_department_id: uuid.UUID | None = None,
) -> MachineMaintenanceLog:
    department = (
        await db.execute(
            select(Department).where(
                Department.id == payload.department_id,
                Department.facility_id == facility_id,
            )
        )
    ).scalar_one_or_none()
    if department is None:
        raise DepartmentNotFound
    if not (payload.performed_by_vendor or "").strip():
        # Who did the work is the point of the record (QA 17 Oct 2026).
        raise MaintenanceRefused(
            "performed_by_required", "Enter who performed the service: the vendor, or the in-house engineer's name.",
        )
    if payload.maintenance_type == "breakdown" and payload.downtime_minutes is None:
        raise MaintenanceRefused("downtime_required", "Enter how long the machine was out of use for a breakdown.")
    machine, linked_equipment = await _registered_machine(
        db, facility_id, payload.machine_id, payload.equipment_id
    )
    if linked_equipment is not None:
        eq_dept_id = getattr(linked_equipment, "department_id", None)
        if enforce_department_id is not None and eq_dept_id != enforce_department_id:
            raise MaintenanceRefused(
                "equipment_out_of_scope",
                "You can only log maintenance for machines assigned to your own department.",
            )
        if eq_dept_id is not None and eq_dept_id != department.id:
            raise MaintenanceRefused(
                "equipment_department_mismatch",
                "This machine belongs to a different department. Choose the machine's owning department.",
            )

    row = MachineMaintenanceLog(
        id=uuid.uuid4(),
        machine_id=machine,
        equipment_id=linked_equipment.id if linked_equipment is not None else None,
        department_id=department.id,
        maintenance_type=payload.maintenance_type,
        performed_at=payload.performed_at,
        performed_by_vendor=payload.performed_by_vendor,
        downtime_minutes=payload.downtime_minutes,
        notes=payload.notes,
        created_by=actor_id,
    )
    db.add(row)
    await db.flush()

    if linked_equipment is not None:
        # Closed-loop biomedical sync: return down/maintenance equipment to working
        # when requested, and advance next PM due date on preventive service.
        if payload.mark_equipment_working and linked_equipment.status in ("down", "maintenance"):
            await equipment_service.change_status(
                db,
                linked_equipment,
                to_status="working",
                reason=f"Returned to service after {payload.maintenance_type} maintenance ({payload.performed_by_vendor})",
                user_id=actor_id,
            )
        # A breakdown was logged while the register still said "Working"
        # (QA, 28 Dec 2026).
        if payload.mark_equipment_down and linked_equipment.status == "working":
            await equipment_service.change_status(
                db,
                linked_equipment,
                to_status="down",
                reason=payload.notes or f"Not working after {payload.maintenance_type} visit ({payload.performed_by_vendor})",
                user_id=actor_id,
            )
        if payload.maintenance_type == "preventive" and linked_equipment.pm_interval_days:
            performed_day = payload.performed_at.astimezone(UTC).date()
            linked_equipment.next_pm_due_at = performed_day + timedelta(
                days=linked_equipment.pm_interval_days
            )
            await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        action="create",
        resource_type="machine_maintenance_logs",
        resource_id=row.id,
        user_id=actor_id,
        new_value={
            "machine_id": row.machine_id,
            "department_id": str(row.department_id),
            "maintenance_type": row.maintenance_type,
            "performed_at": row.performed_at.isoformat(),
            "downtime_minutes": row.downtime_minutes,
        },
    )
    await db.refresh(row)
    return row


def _scoped_logs(facility_id: uuid.UUID):
    return (
        select(MachineMaintenanceLog)
        .join(Department, Department.id == MachineMaintenanceLog.department_id)
        .where(Department.facility_id == facility_id)
    )


async def get_maintenance_log(
    db: AsyncSession, *, log_id: uuid.UUID, facility_id: uuid.UUID
) -> MachineMaintenanceLog:
    row = (
        await db.execute(
            _scoped_logs(facility_id).where(MachineMaintenanceLog.id == log_id)
        )
    ).scalar_one_or_none()
    if row is None:
        raise MaintenanceLogNotFound
    return row


async def list_maintenance_logs(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    machine_id: str | None = None,
    department_id: uuid.UUID | None = None,
    maintenance_type: str | None = None,
    performed_from: datetime | None = None,
    performed_to: datetime | None = None,
    page: int = 1,
    page_size: int = 20,
) -> tuple[list[MachineMaintenanceLog], int]:
    statement = _scoped_logs(facility_id)
    if machine_id is not None and machine_id.strip():
        # Part of a name or tag, any case: typing "mr" found nothing because
        # the filter wanted the exact stored value (QA 17 Oct 2026).
        escaped = escape_like(machine_id)
        statement = statement.where(MachineMaintenanceLog.machine_id.ilike(f"%{escaped}%", escape="\\"))
    if department_id is not None:
        statement = statement.where(
            MachineMaintenanceLog.department_id == department_id
        )
    if maintenance_type is not None:
        statement = statement.where(
            MachineMaintenanceLog.maintenance_type == maintenance_type
        )
    if performed_from is not None:
        statement = statement.where(
            MachineMaintenanceLog.performed_at >= performed_from
        )
    if performed_to is not None:
        statement = statement.where(MachineMaintenanceLog.performed_at <= performed_to)

    total = (
        await db.execute(select(func.count()).select_from(statement.subquery()))
    ).scalar_one()
    rows = await db.execute(
        statement.order_by(
            MachineMaintenanceLog.performed_at.desc(),
            MachineMaintenanceLog.created_at.desc(),
            MachineMaintenanceLog.id.desc(),
        )
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    return list(rows.scalars().all()), total
