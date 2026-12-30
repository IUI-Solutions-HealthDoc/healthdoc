"""Which wards a caller's ward-services screens cover.

A head of department runs one department. Kitchen, laundry, housekeeping and
equipment used to show an HOD every ward in the facility (QA Dec 2026), which
is both noise and more than the role needs. The owner decided (15 Dec 2026)
that an HOD sees only wards whose `department_id` is their own department.

Roles that run the whole floor (nurse, admin, supervisor) keep the
facility-wide view even if the same account also holds `hod`. A ward with no
department set is visible to them and hidden from HODs: the admin assigns it on
Admin → Beds. An HOD with no department sees nothing rather than everything;
an empty screen with a reason is the honest answer, not a guess.

A bed may belong to another department than its ward (30 Dec 2026). That
department's HOD covers the patient in the bed, and nobody else in the ward.
"""

from __future__ import annotations

import re
import uuid

from fastapi import HTTPException
from sqlalchemy import ColumnElement, false, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Bed, Ward
from app.auth.deps import DbUser

FACILITY_WIDE_ROLES = frozenset({"admin", "nurse", "supervisor", "superadmin"})

_BED_SORT_TOKEN_RE = re.compile(r"(\d+)")


def natural_bed_sort_key(bed_number: str) -> tuple[int, tuple[tuple[int, int | str], ...]]:
    """Natural alphanumeric bed sort so F-01, F-02, ..., F-10 sort in order
    and bare-numeric outliers (3, 223) sort after letter-prefixed beds."""
    cleaned = (bed_number or "").strip()
    starts_with_digit = 1 if (not cleaned or cleaned[0].isdigit()) else 0
    tokens = _BED_SORT_TOKEN_RE.split(cleaned)
    parts = tuple((0, int(tok)) if tok.isdigit() else (1, tok.lower()) for tok in tokens if tok)
    return (starts_with_digit, parts)


def is_department_scoped(user: DbUser) -> bool:
    roles = set(user.roles)
    return "hod" in roles and not (roles & FACILITY_WIDE_ROLES)


def ward_filter(user: DbUser) -> ColumnElement[bool] | None:
    """A WHERE clause on `Ward`, or None when the caller sees every ward."""
    if not is_department_scoped(user):
        return None
    if user.department_id is None:
        return false()
    return Ward.department_id == user.department_id


def admission_filter(user: DbUser) -> ColumnElement[bool] | None:
    """A WHERE clause for a query that has both `Admission` and `Ward`: the
    patients in the caller's wards, and in their department's beds elsewhere."""
    if not is_department_scoped(user):
        return None
    if user.department_id is None:
        return false()
    return or_(
        Ward.department_id == user.department_id,
        Admission.bed_id.in_(select(Bed.id).where(Bed.department_id == user.department_id)),
    )


def ward_or_beds_filter(user: DbUser) -> ColumnElement[bool] | None:
    """Wards to list for a caller who picks a bed: their own, and any that has
    a bed of their department."""
    if not is_department_scoped(user):
        return None
    if user.department_id is None:
        return false()
    return or_(
        Ward.department_id == user.department_id,
        Ward.id.in_(select(Bed.ward_id).where(Bed.department_id == user.department_id)),
    )


def bed_filter(user: DbUser) -> ColumnElement[bool] | None:
    """The beds a caller may see within the wards above; needs `Bed` and `Ward`."""
    if not is_department_scoped(user):
        return None
    if user.department_id is None:
        return false()
    return or_(Ward.department_id == user.department_id, Bed.department_id == user.department_id)


def department_filter(user: DbUser, column) -> ColumnElement[bool] | None:
    """The same rule for a table that carries its own department column."""
    if not is_department_scoped(user):
        return None
    if user.department_id is None:
        return false()
    return column == user.department_id


async def ensure_ward_in_scope(db: AsyncSession, user: DbUser, ward_id: uuid.UUID | None) -> None:
    """404, never 403, for a ward outside the caller's department: the same
    rule as another facility's record, so the answer does not confirm the ward."""
    clause = ward_filter(user)
    if clause is None:
        return
    if ward_id is None:
        raise HTTPException(422, {"code": "ward_required", "message": "Choose one of your department's wards"})
    found = (
        await db.execute(
            select(Ward.id).where(Ward.id == ward_id, Ward.facility_id == user.facility_id, clause)
        )
    ).scalar_one_or_none()
    if found is None:
        raise HTTPException(404, {"code": "ward_not_found", "message": "Ward not found"})


async def ensure_bed_in_scope(
    db: AsyncSession, user: DbUser, ward_id: uuid.UUID, bed_id: uuid.UUID
) -> None:
    """Like ensure_ward_in_scope, for a caller who names the bed too."""
    clause = bed_filter(user)
    if clause is None:
        return
    found = await db.scalar(
        select(Bed.id).join(Ward, Ward.id == Bed.ward_id)
        .where(Bed.id == bed_id, Bed.ward_id == ward_id, Ward.facility_id == user.facility_id, clause)
    )
    if found is None:
        raise HTTPException(404, {"code": "ward_not_found", "message": "Ward not found"})
