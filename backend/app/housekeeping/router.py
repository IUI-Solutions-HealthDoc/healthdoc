"""Housekeeping: room and bed cleaning tasks.

Bed turnovers arrive on their own from discharge and transfer. Ward staff
raise the rest (a spill, a routine or isolation clean). Starting a task names
the cleaner; completing it records what was done and, for a bed turnover,
returns the bed to the vacant pool. Linen stripped during a clean can be sent
to the laundry from the same form.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import and_, case, not_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Bed, Ward
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.idempotency import check_idempotency, hash_request_body, record_idempotent_response
from app.common.search import escape_like
from app.housekeeping import service
from app.housekeeping.models import OPEN_STATUSES, TASK_PRIORITIES, TASK_TYPES, HousekeepingTask
from app.laundry.models import LINEN_ITEM_TYPES
from app.users.models import User
from app.wards.scope import ensure_ward_in_scope, ward_filter

_STAFF = ("nurse", "admin", "hod", "supervisor")

router = APIRouter(prefix="/housekeeping", tags=["housekeeping"], dependencies=[Depends(require_roles(*_STAFF))])

TaskType = Literal[TASK_TYPES]  # type: ignore[valid-type]
Priority = Literal[TASK_PRIORITIES]  # type: ignore[valid-type]
ItemType = Literal[LINEN_ITEM_TYPES]  # type: ignore[valid-type]


async def _idempotency_key(idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None) -> str:
    if not idempotency_key:
        raise HTTPException(400, {"code": "missing_idempotency_key", "message": "Idempotency-Key header is required"})
    return idempotency_key


def _refused(exc: Exception) -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message})  # type: ignore[attr-defined]


class TaskCreate(BaseModel):
    ward_id: uuid.UUID
    bed_id: uuid.UUID | None = None
    task_type: TaskType
    priority: Priority = "routine"
    notes: str | None = Field(default=None, max_length=500)
    isolation_protocol: bool = False


class TaskStart(BaseModel):
    assigned_to_name: str | None = Field(default=None, max_length=120)


class LinenLine(BaseModel):
    item_type: ItemType
    quantity: int = Field(ge=1, le=1000)


class TaskComplete(BaseModel):
    assigned_to_name: str | None = Field(default=None, max_length=120)
    linen_changed: bool = False
    mattress_disinfected: bool = False
    surfaces_disinfected: bool = False
    waste_removed: bool = False
    notes: str | None = Field(default=None, max_length=500)
    #: Linen stripped here and sent to the laundry, if any.
    linen_items: list[LinenLine] = Field(default_factory=list, max_length=len(LINEN_ITEM_TYPES))
    linen_infected: bool = False


class TaskCancel(BaseModel):
    reason: str = Field(min_length=1, max_length=500)


class TaskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    ward_id: uuid.UUID
    ward_name: str | None = None
    bed_id: uuid.UUID | None
    bed_number: str | None = None
    task_type: str
    priority: str
    source: str
    status: str
    notes: str | None
    requested_at: datetime
    assigned_to_name: str | None
    started_at: datetime | None
    completed_at: datetime | None
    linen_changed: bool
    mattress_disinfected: bool
    surfaces_disinfected: bool
    waste_removed: bool
    linen_batch_id: uuid.UUID | None
    cancel_reason: str | None
    isolation_protocol: bool = False
    verified_at: datetime | None = None
    completed_by: uuid.UUID | None = None
    #: Who raised, started, closed and verified it.
    requested_by_name: str | None = None
    started_by_name: str | None = None
    completed_by_name: str | None = None
    verified_by_name: str | None = None


async def _staff_names(db: AsyncSession, tasks: list[HousekeepingTask]) -> dict[uuid.UUID, str]:
    ids = {
        uid
        for t in tasks
        for uid in (t.requested_by, t.started_by, t.completed_by, t.verified_by)
        if uid is not None
    }
    if not ids:
        return {}
    rows = await db.execute(select(User.id, User.full_name, User.username).where(User.id.in_(ids)))
    return {uid: (full_name or username) for uid, full_name, username in rows.all()}


def _with_names(task: HousekeepingTask, names: dict[uuid.UUID, str]) -> dict:
    return {
        "requested_by_name": names.get(task.requested_by) if task.requested_by else None,
        "started_by_name": names.get(task.started_by) if task.started_by else None,
        "completed_by_name": names.get(task.completed_by) if task.completed_by else None,
        "verified_by_name": names.get(task.verified_by) if task.verified_by else None,
    }


async def _out(db: AsyncSession, task: HousekeepingTask) -> TaskOut:
    ward = await db.get(Ward, task.ward_id)
    bed = await db.get(Bed, task.bed_id) if task.bed_id else None
    names = await _staff_names(db, [task])
    return TaskOut.model_validate(task).model_copy(
        update={
            "ward_name": ward.name if ward else None,
            "bed_number": bed.bed_number if bed else None,
            **_with_names(task, names),
        }
    )


@router.get("/tasks", response_model=list[TaskOut])
async def list_tasks(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    state: Literal["open", "closed"] = Query("open"),
    ward_id: uuid.UUID | None = Query(None),
    bed: str | None = Query(None, max_length=30, description="Part of a bed number"),
    limit: int | None = Query(None, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> list[TaskOut]:
    base = select(HousekeepingTask, Ward.name, Bed.bed_number).join(Ward, Ward.id == HousekeepingTask.ward_id).outerjoin(
        Bed, Bed.id == HousekeepingTask.bed_id
    ).where(HousekeepingTask.facility_id == current_db_user.facility_id)
    if ward_id is not None:
        base = base.where(HousekeepingTask.ward_id == ward_id)
    if isinstance(bed, str) and bed.strip():
        base = base.where(Bed.bed_number.ilike(f"%{escape_like(bed)}%", escape="\\"))
    if (clause := ward_filter(current_db_user)) is not None:
        base = base.where(clause)
    awaiting_verification = and_(
        HousekeepingTask.status == "done",
        HousekeepingTask.isolation_protocol.is_(True),
        HousekeepingTask.verified_at.is_(None),
    )
    if state == "open":
        base = base.where(or_(HousekeepingTask.status.in_(OPEN_STATUSES), awaiting_verification))
        ordered = base.order_by(
            case((HousekeepingTask.priority == "urgent", 0), else_=1), HousekeepingTask.requested_at
        )
    else:
        base = base.where(
            HousekeepingTask.status.not_in(OPEN_STATUSES),
            not_(awaiting_verification),
        )
        ordered = base.order_by(HousekeepingTask.completed_at.desc())

    effective_limit = limit if isinstance(limit, int) else (100 if state == "closed" else 200)
    effective_offset = offset if isinstance(offset, int) else 0
    stmt = ordered.offset(effective_offset).limit(effective_limit)
    rows = (await db.execute(stmt)).all()
    names = await _staff_names(db, [task for task, _, _ in rows])
    return [
        TaskOut.model_validate(task).model_copy(
            update={"ward_name": ward_name, "bed_number": bed_number, **_with_names(task, names)}
        )
        for task, ward_name, bed_number in rows
    ]


async def _replay_or_none(db, key, endpoint, payload, user_id):
    request_hash = hash_request_body(payload)
    cached = await check_idempotency(db, key, endpoint, request_hash, user_id)
    return TaskOut.model_validate(cached.response_body) if cached is not None else None


@router.post("/tasks", status_code=201, response_model=TaskOut)
async def raise_task(
    payload: TaskCreate,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> TaskOut:
    endpoint = "POST /housekeeping/tasks"
    if (cached := await _replay_or_none(db, idempotency_key, endpoint, payload, current_db_user.id)) is not None:
        return cached
    await ensure_ward_in_scope(db, current_db_user, payload.ward_id)
    try:
        task = await service.raise_task(
            db, facility_id=current_db_user.facility_id, user_id=current_db_user.id, **payload.model_dump()
        )
    except service.HousekeepingError as exc:
        raise _refused(exc) from None
    out = await _out(db, task)
    await record_idempotent_response(db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.post("/tasks/{task_id}/start", response_model=TaskOut)
async def start_task(
    task_id: uuid.UUID,
    payload: TaskStart,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> TaskOut:
    endpoint = f"POST /housekeeping/tasks/{task_id}/start"
    if (cached := await _replay_or_none(db, idempotency_key, endpoint, payload, current_db_user.id)) is not None:
        return cached
    try:
        task = await service.get_scoped(db, task_id, current_db_user.facility_id, lock=True)
        await ensure_ward_in_scope(db, current_db_user, task.ward_id)
        await service.start(db, task, user_id=current_db_user.id, assigned_to_name=payload.assigned_to_name)
    except service.HousekeepingError as exc:
        raise _refused(exc) from None
    out = await _out(db, task)
    await record_idempotent_response(db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.post("/tasks/{task_id}/complete", response_model=TaskOut)
async def complete_task(
    task_id: uuid.UUID,
    payload: TaskComplete,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> TaskOut:
    endpoint = f"POST /housekeeping/tasks/{task_id}/complete"
    if (cached := await _replay_or_none(db, idempotency_key, endpoint, payload, current_db_user.id)) is not None:
        return cached
    from app.laundry.service import LaundryError

    try:
        task = await service.get_scoped(db, task_id, current_db_user.facility_id, lock=True)
        await ensure_ward_in_scope(db, current_db_user, task.ward_id)
        await service.complete(
            db, task, user_id=current_db_user.id, assigned_to_name=payload.assigned_to_name,
            linen_changed=payload.linen_changed, mattress_disinfected=payload.mattress_disinfected,
            surfaces_disinfected=payload.surfaces_disinfected, waste_removed=payload.waste_removed,
            notes=payload.notes, linen_items=[(line.item_type, line.quantity) for line in payload.linen_items],
            linen_infected=payload.linen_infected,
        )
    except (service.HousekeepingError, LaundryError) as exc:
        raise _refused(exc) from None
    out = await _out(db, task)
    await record_idempotent_response(db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


class _TaskVerifyPayload(BaseModel):
    task_id: uuid.UUID


@router.post(
    "/tasks/{task_id}/verify",
    response_model=TaskOut,
    dependencies=[Depends(require_roles("supervisor", "admin", "hod"))],
)
async def verify_task(
    task_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> TaskOut:
    endpoint = f"POST /housekeeping/tasks/{task_id}/verify"
    if (
        cached := await _replay_or_none(
            db, idempotency_key, endpoint, _TaskVerifyPayload(task_id=task_id), current_db_user.id
        )
    ) is not None:
        return cached
    try:
        task = await service.get_scoped(db, task_id, current_db_user.facility_id, lock=True)
        await ensure_ward_in_scope(db, current_db_user, task.ward_id)
        await service.verify(db, task, user_id=current_db_user.id)
    except service.HousekeepingError as exc:
        raise _refused(exc) from None
    out = await _out(db, task)
    await record_idempotent_response(db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out


@router.post("/tasks/{task_id}/cancel", response_model=TaskOut, dependencies=[Depends(require_roles("nurse", "admin", "supervisor", "hod"))])
async def cancel_task(
    task_id: uuid.UUID,
    payload: TaskCancel,
    current_db_user: CurrentDbUser,
    idempotency_key: Annotated[str, Depends(_idempotency_key)],
    db: AsyncSession = Depends(get_db),
) -> TaskOut:
    endpoint = f"POST /housekeeping/tasks/{task_id}/cancel"
    if (cached := await _replay_or_none(db, idempotency_key, endpoint, payload, current_db_user.id)) is not None:
        return cached
    try:
        task = await service.get_scoped(db, task_id, current_db_user.facility_id, lock=True)
        await ensure_ward_in_scope(db, current_db_user, task.ward_id)
        await service.cancel(db, task, user_id=current_db_user.id, reason=payload.reason)
    except service.HousekeepingError as exc:
        raise _refused(exc) from None
    out = await _out(db, task)
    await record_idempotent_response(db, idempotency_key, endpoint, 200, out.model_dump(mode="json"), current_db_user.id)
    return out
