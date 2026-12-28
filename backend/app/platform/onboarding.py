"""Bring a new facility into an existing deployment: the superadmin's job.

Three explicit steps:

  1. create the facility (code, name, state, timezone, ownership, HFR id) —
     refuses duplicate facility codes or HFR ids.
  2. create its first admin (and, when needed, additional / recovery admins
     for lockout recovery): Keycloak first, as everywhere, then the users
     row at that facility. Ongoing staff provisioning belongs to the
     facility's own admin through the ordinary Users screen.
  3. copy the setup of an existing facility: departments, their rooms,
     wards, stock locations and the current tariff. Refuses to run twice
     once departments exist. Catalogues that are already shared (lab
     analytes, vaccines, drugs) are not copied. Tariff rows are authored
     by the new facility's admin, because a superadmin is not a user of
     any facility, and a price list must name who set it.

Speaking to ABDM as this facility is separate and deliberate: its HFR id
must also be linked to the bridge at NHA and listed in
ABDM_ADDITIONAL_HFR_FACILITY_IDS (integrations/abdm/facilities.py).
"""

from __future__ import annotations

import re
import uuid
import zoneinfo
from datetime import date

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.billing.models import ChargeMaster
from app.platform import geo
from app.users.models import Facility, User

#: HFR facility ids as NHA issues them: IN0910034387, IN2710005985.
HFR_ID = re.compile(r"^IN\d{10}$")
FACILITY_CODE = re.compile(r"^[A-Za-z0-9_]{1,20}$")


class OnboardingError(ValueError):
    def __init__(self, code: str, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def check_timezone(name: str) -> str:
    try:
        zoneinfo.ZoneInfo(name)
    except (zoneinfo.ZoneInfoNotFoundError, ValueError) as exc:
        raise OnboardingError("invalid_timezone", f"Unknown timezone {name!r}", 422) from exc
    return name


async def _hfr_id_free(db: AsyncSession, hfr_id: str | None, *, except_id: uuid.UUID | None = None) -> None:
    """One facility per HFR id: two would make an ABDM callback ambiguous."""
    if hfr_id is None:
        return
    if not HFR_ID.match(hfr_id):
        raise OnboardingError("invalid_hfr_id", "An HFR facility id looks like IN0910034387", 422)
    held = (
        await db.execute(
            select(Facility.id).where(Facility.hfr_facility_id == hfr_id, Facility.id != except_id)
        )
    ).first()
    if held is not None:
        raise OnboardingError("hfr_id_in_use", "Another facility already has this HFR id")


def _clean_optional_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


async def create_facility(
    db: AsyncSession,
    *,
    code: str,
    name: str,
    state_code: str,
    timezone: str,
    ownership: str | None,
    hfr_facility_id: str | None,
    district: str | None = None,
    block: str | None = None,
    name_hi: str | None = None,
    facility_type: str | None = None,
) -> Facility:
    if not FACILITY_CODE.match(code):
        raise OnboardingError("invalid_code", "Use 1 to 20 letters, digits or underscores", 422)
    cleaned_name = name.strip()
    if not cleaned_name:
        raise OnboardingError("invalid_name", "Facility name is required", 422)
    try:
        normalized_state = geo.normalize_state_code(state_code)
    except ValueError as exc:
        raise OnboardingError("invalid_state_code", str(exc), 422) from exc
    cleaned_hfr = _clean_optional_text(hfr_facility_id)
    if (await db.execute(select(Facility.id).where(Facility.code == code))).first() is not None:
        raise OnboardingError("code_in_use", "Another facility already has this code")
    await _hfr_id_free(db, cleaned_hfr)
    facility = Facility(
        id=uuid.uuid4(),
        code=code,
        name=cleaned_name,
        name_hi=_clean_optional_text(name_hi),
        state_code=normalized_state,
        timezone=check_timezone(timezone),
        ownership=ownership,
        hfr_facility_id=cleaned_hfr,
        district=_clean_optional_text(district),
        block=_clean_optional_text(block),
        facility_type=_clean_optional_text(facility_type),
        is_active=True,
    )
    db.add(facility)
    await db.flush()
    return facility


async def update_facility(db: AsyncSession, facility: Facility, changes: dict) -> Facility:
    normalized = dict(changes)
    if "name" in normalized:
        cleaned_name = (normalized["name"] or "").strip() if isinstance(normalized["name"], str) else ""
        if not cleaned_name:
            raise OnboardingError("invalid_name", "Facility name is required", 422)
        normalized["name"] = cleaned_name
    for opt_field in ("name_hi", "district", "block", "facility_type", "hfr_facility_id"):
        if opt_field in normalized and isinstance(normalized[opt_field], str):
            normalized[opt_field] = _clean_optional_text(normalized[opt_field])
    if "hfr_facility_id" in normalized:
        await _hfr_id_free(db, normalized["hfr_facility_id"], except_id=facility.id)
    if "timezone" in normalized:
        check_timezone(normalized["timezone"])
    for field, value in normalized.items():
        setattr(facility, field, value)
    await db.flush()
    return facility


async def earliest_staff(db: AsyncSession, facility_id: uuid.UUID) -> User | None:
    """The facility's earliest active account: the admin the superadmin created."""
    return (
        await db.execute(
            select(User)
            .where(User.facility_id == facility_id, User.is_active.is_(True))
            .order_by(User.created_at, User.id)
            .limit(1)
        )
    ).scalar_one_or_none()


async def copy_setup(
    db: AsyncSession, *, source: Facility, target: Facility, author_id: uuid.UUID, today: date
) -> dict[str, int]:
    """Departments with their rooms, wards and stock locations re-pointed to
    the copies, and the tariff in force today. Refuses a facility that
    already has departments: a second copy would duplicate every one."""
    from sqlalchemy import text

    if source.id == target.id:
        raise OnboardingError("same_facility", "Copy the setup from another facility", 422)
    has = (
        await db.execute(text("SELECT count(*) FROM departments WHERE facility_id = :f"), {"f": target.id})
    ).scalar_one()
    if has:
        raise OnboardingError("setup_exists", "This facility already has departments")

    departments = (
        await db.execute(
            text("SELECT id, name, name_hi, code, is_active FROM departments WHERE facility_id = :f"),
            {"f": source.id},
        )
    ).all()
    mapping: dict[uuid.UUID, uuid.UUID] = {}
    for row in departments:
        mapping[row.id] = uuid.uuid4()
        await db.execute(
            text("INSERT INTO departments (id, name, name_hi, code, facility_id, is_active) "
                 "VALUES (:id, :name, :name_hi, :code, :f, :active)"),
            {"id": mapping[row.id], "name": row.name, "name_hi": row.name_hi, "code": row.code,
             "f": target.id, "active": row.is_active},
        )
    counts = {"departments": len(departments), "rooms": 0, "wards": 0, "stock_locations": 0, "tariff_rows": 0}
    for row in (await db.execute(
        text("SELECT r.department_id, r.room_number, r.is_active FROM rooms r "
             "JOIN departments d ON d.id = r.department_id WHERE d.facility_id = :f"), {"f": source.id},
    )).all():
        await db.execute(
            text("INSERT INTO rooms (id, department_id, room_number, is_active) VALUES (:id, :d, :n, :a)"),
            {"id": uuid.uuid4(), "d": mapping[row.department_id], "n": row.room_number, "a": row.is_active},
        )
        counts["rooms"] += 1
    for row in (await db.execute(
        text("SELECT name, name_hi, department_id, is_active FROM wards WHERE facility_id = :f"), {"f": source.id},
    )).all():
        await db.execute(
            text("INSERT INTO wards (id, name, name_hi, department_id, facility_id, is_active) "
                 "VALUES (:id, :name, :name_hi, :d, :f, :a)"),
            {"id": uuid.uuid4(), "name": row.name, "name_hi": row.name_hi,
             "d": mapping.get(row.department_id), "f": target.id, "a": row.is_active},
        )
        counts["wards"] += 1
    for row in (await db.execute(
        text("SELECT name, location_type, department_id FROM stock_locations WHERE facility_id = :f"),
        {"f": source.id},
    )).all():
        await db.execute(
            text("INSERT INTO stock_locations (id, name, location_type, department_id, facility_id) "
                 "VALUES (:id, :name, :t, :d, :f)"),
            {"id": uuid.uuid4(), "name": row.name, "t": row.location_type,
             "d": mapping.get(row.department_id), "f": target.id},
        )
        counts["stock_locations"] += 1
    tariff = (
        await db.execute(
            select(ChargeMaster).where(
                ChargeMaster.facility_id == source.id,
                ChargeMaster.is_active.is_(True),
                ChargeMaster.effective_from <= today,
                (ChargeMaster.effective_to.is_(None)) | (ChargeMaster.effective_to >= today),
            )
        )
    ).scalars().all()
    for row in tariff:
        db.add(ChargeMaster(
            id=uuid.uuid4(), facility_id=target.id, charge_code=row.charge_code, description=row.description,
            description_hi=row.description_hi, charge_category=row.charge_category, unit_price=row.unit_price,
            scheme_code=row.scheme_code, effective_from=today, effective_to=None, is_active=True,
            created_by=author_id,
        ))
        counts["tariff_rows"] += 1
    await db.flush()
    return counts


async def staff_count(db: AsyncSession, facility_id: uuid.UUID) -> int:
    return int((await db.execute(select(func.count()).where(User.facility_id == facility_id))).scalar_one())


async def facility_onboarding_flags(
    db: AsyncSession, facility_ids: list[uuid.UUID]
) -> tuple[set[uuid.UUID], set[uuid.UUID]]:
    """Boolean onboarding status for a batch of facilities: (has_admin_ids, has_setup_ids).

    Returns only facility IDs (never staff usernames, counts, or clinical data) so
    superadmin's facility list preserves #464 tenant isolation.
    """
    if not facility_ids:
        return set(), set()
    from app.departments.models import Department

    admin_ids = set(
        (
            await db.execute(
                select(User.facility_id)
                .where(User.facility_id.in_(facility_ids), User.is_active.is_(True))
                .distinct()
            )
        ).scalars()
    )
    setup_ids = set(
        (
            await db.execute(
                select(Department.facility_id)
                .where(Department.facility_id.in_(facility_ids))
                .distinct()
            )
        ).scalars()
    )
    return admin_ids, setup_ids
