"""The reception counters a hospital uses, as its admin lists them.

An empty list means the hospital has a single desk and no counter is asked for
or shown anywhere. That is the default: only a hospital with several desks
needs to know which of them a patient was registered at.
"""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.users.models import Facility

router = APIRouter(prefix="/facility/reception-counters", tags=["facility"])

MAX_COUNTERS = 20


def _printable(value: str) -> str:
    if not value.isprintable():
        raise ValueError("Use letters, numbers and spaces in a counter name")
    return value


CounterName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50), AfterValidator(_printable)
]


def _all_different(names: list[str]) -> list[str]:
    if len({name.casefold() for name in names}) != len(names):
        raise ValueError("Each counter needs its own name")
    return names


class ReceptionCounters(BaseModel):
    model_config = ConfigDict(extra="forbid")

    counters: Annotated[list[CounterName], Field(max_length=MAX_COUNTERS), AfterValidator(_all_different)]


@router.put("", response_model=ReceptionCounters, dependencies=[Depends(require_roles("admin"))])
async def set_reception_counters(
    payload: ReceptionCounters, current_db_user: CurrentDbUser, db: Annotated[AsyncSession, Depends(get_db)],
) -> ReceptionCounters:
    """Replace the hospital's list; an empty one switches counters off. Visits
    and tickets keep the counter they were taken at."""
    facility = (
        await db.execute(select(Facility).where(Facility.id == current_db_user.facility_id).with_for_update())
    ).scalar_one()
    before = list(facility.reception_counters)
    if before != payload.counters:
        facility.reception_counters = payload.counters
        await db.flush()
        await write_audit_log(
            db, facility_id=facility.id, user_id=current_db_user.id, action=AuditAction.UPDATE,
            resource_type="facilities", resource_id=facility.id,
            old_value={"reception_counters": before}, new_value={"reception_counters": payload.counters},
        )
    return payload


async def checked_counter(db: AsyncSession, facility_id: uuid.UUID, counter: str | None) -> str | None:
    """`counter` when it is one of this hospital's, None when none was given."""
    if counter is None:
        return None
    counters = await db.scalar(select(Facility.reception_counters).where(Facility.id == facility_id))
    if counter not in (counters or []):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {
            "code": "unknown_counter",
            "message": "This counter isn't on your hospital's list. Choose your counter again at the top.",
        })
    return counter


async def uses_counters(db: AsyncSession, facility_id: uuid.UUID) -> bool:
    return bool(await db.scalar(select(Facility.reception_counters).where(Facility.id == facility_id)))
