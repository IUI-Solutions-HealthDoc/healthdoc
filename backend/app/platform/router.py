"""Platform-safe workspace for the cloud-only superadmin role.

This router deliberately uses the JWT identity rather than CurrentDbUser. A
platform operator does not belong to a hospital, so requiring a users row with
a facility_id is both inaccurate and the reason the role previously had no
usable workspace. Only facility metadata is returned; there are no patient,
encounter, identity-merge or clinical joins here.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator
from sqlalchemy import and_, case, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.deps import record_platform_actor
from app.auth.deps import AuthUser, require_roles
from app.common.config import get_settings
from app.common.db import get_db
from app.departments.models import Department
from app.dpdp import service as dpdp_service
from app.dpdp.schemas import ConsentManagerCreate, ConsentManagerOut, ConsentManagerUpdate
from app.monitor.models import MonitorScope
from app.platform import geo, onboarding
from app.users.models import Facility, User
from app.users.schemas import StaffUsername
from app.users.service import KeycloakAdmin

log = logging.getLogger(__name__)

router = APIRouter(
    prefix="/platform",
    tags=["platform"],
    dependencies=[Depends(require_roles("superadmin")), Depends(record_platform_actor)],
)


class PlatformFacilityOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    code: str
    name: str
    name_hi: str | None = None
    state_code: str
    district: str | None
    block: str | None = None
    facility_type: str | None
    hfr_facility_id: str | None
    ownership: Literal["government", "private"] | None = None
    timezone: str
    is_active: bool
    publish_availability: bool = False
    publish_pharmacy_stock: bool = False
    #: True once the facility has at least one active admin/staff account.
    has_admin: bool = False
    #: True once the facility has at least one department (initial setup completed).
    has_setup: bool = False


def _facility_out(
    facility: Facility, *, has_admin: bool = False, has_setup: bool = False
) -> PlatformFacilityOut:
    return PlatformFacilityOut.model_validate(facility).model_copy(
        update={"has_admin": has_admin, "has_setup": has_setup}
    )


class PlatformFacilityCountsOut(BaseModel):
    all: int
    active: int
    needs_setup: int
    inactive: int


class PlatformFacilityListOut(BaseModel):
    items: list[PlatformFacilityOut]
    total: int
    page: int
    page_size: int
    counts: PlatformFacilityCountsOut | None = None


class PlatformStateOut(BaseModel):
    code: str
    name: str
    active: bool
    districts: list[str]


class PlatformLocationsOut(BaseModel):
    active_states: list[str]
    states: list[PlatformStateOut]


@router.get("/locations", response_model=PlatformLocationsOut)
async def get_platform_locations(
    _user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> PlatformLocationsOut:
    """Canonical Indian States/UTs (ISO 3166-2:IN) and merged LGD/facility districts."""
    return PlatformLocationsOut(**(await geo.list_platform_locations(db)))


@router.get("/facilities", response_model=PlatformFacilityListOut)
async def list_platform_facilities(
    _user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
    search: Annotated[str | None, Query(max_length=100)] = None,
    state_code: Annotated[str | None, Query(max_length=5)] = None,
    status: Annotated[Literal["all", "active", "inactive", "needs_setup"] | None, Query()] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 50,
) -> PlatformFacilityListOut:
    base_filters = []
    if search and search.strip():
        escaped = search.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        term = f"%{escaped}%"
        base_filters.append(
            or_(
                Facility.name.ilike(term, escape="\\"),
                Facility.code.ilike(term, escape="\\"),
                Facility.hfr_facility_id.ilike(term, escape="\\"),
                # "Nothing is getting searched" for a state or district (QA 17 Oct 2026).
                Facility.state_code.ilike(term, escape="\\"),
                Facility.district.ilike(term, escape="\\"),
            )
        )
    if state_code and state_code.strip():
        base_filters.append(func.upper(Facility.state_code) == state_code.strip().upper())

    has_admin_expr = exists(
        select(1).where(User.facility_id == Facility.id, User.is_active.is_(True))
    )
    has_setup_expr = exists(select(1).where(Department.facility_id == Facility.id))
    needs_setup_expr = and_(Facility.is_active.is_(True), or_(~has_admin_expr, ~has_setup_expr))

    counts_stmt = select(
        func.count().label("all"),
        func.coalesce(func.sum(case((Facility.is_active.is_(True), 1), else_=0)), 0).label("active"),
        func.coalesce(func.sum(case((needs_setup_expr, 1), else_=0)), 0).label("needs_setup"),
        func.coalesce(func.sum(case((Facility.is_active.is_(False), 1), else_=0)), 0).label("inactive"),
    ).select_from(Facility)
    if base_filters:
        counts_stmt = counts_stmt.where(*base_filters)
    c_row = (await db.execute(counts_stmt)).one()
    counts = PlatformFacilityCountsOut(
        all=int(c_row.all or 0),
        active=int(c_row.active or 0),
        needs_setup=int(c_row.needs_setup or 0),
        inactive=int(c_row.inactive or 0),
    )

    filters = list(base_filters)
    if status == "active":
        filters.append(Facility.is_active.is_(True))
    elif status == "inactive":
        filters.append(Facility.is_active.is_(False))
    elif status == "needs_setup":
        filters.append(needs_setup_expr)

    query = select(Facility)
    count_query = select(func.count()).select_from(Facility)
    if filters:
        query = query.where(*filters)
        count_query = count_query.where(*filters)

    rows = (
        await db.execute(
            query.order_by(Facility.name.asc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    ).scalars().all()
    total = int((await db.execute(count_query)).scalar_one())
    admin_ids, setup_ids = await onboarding.facility_onboarding_flags(db, [row.id for row in rows])
    return PlatformFacilityListOut(
        items=[
            _facility_out(row, has_admin=row.id in admin_ids, has_setup=row.id in setup_ids)
            for row in rows
        ],
        total=total,
        page=page,
        page_size=page_size,
        counts=counts,
    )


# =============================================================================
# Onboarding a facility (platform/onboarding.py)
# =============================================================================

class PlatformFacilityCreate(BaseModel):
    code: str = Field(min_length=1, max_length=20)
    name: str = Field(min_length=1, max_length=200)
    name_hi: str | None = Field(default=None, max_length=200)
    state_code: str = Field(min_length=2, max_length=5)
    timezone: str = "Asia/Kolkata"
    district: str | None = Field(default=None, max_length=100)
    block: str | None = Field(default=None, max_length=100)
    facility_type: str | None = Field(default=None, max_length=50)
    ownership: Literal["government", "private"] | None = None
    hfr_facility_id: str | None = None

    @field_validator("state_code")
    @classmethod
    def _validate_state_code(cls, value: str) -> str:
        return geo.normalize_state_code(value)


class PlatformFacilityUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=200)
    name_hi: str | None = Field(default=None, max_length=200)
    district: str | None = Field(default=None, max_length=100)
    block: str | None = Field(default=None, max_length=100)
    facility_type: str | None = Field(default=None, max_length=50)
    ownership: Literal["government", "private"] | None = None
    hfr_facility_id: str | None = None
    is_active: bool | None = None
    #: List free beds and blood stock on the public /availability page.
    publish_availability: bool | None = None
    #: List pharmacy stock on the public page the counter's QR code opens.
    publish_pharmacy_stock: bool | None = None


class PlatformFacilityAdminOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    username: str
    full_name: str
    email: str | None = None
    is_active: bool
    created_at: datetime


class PlatformAdminCreate(BaseModel):
    username: StaffUsername
    full_name: str = Field(min_length=1, max_length=200)
    email: EmailStr | None = None
    temporary_password: str = Field(min_length=8, repr=False)


class PlatformCopySetup(BaseModel):
    source_facility_id: uuid.UUID


def _refused(exc: onboarding.OnboardingError) -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message})


async def _facility(db: AsyncSession, facility_id: uuid.UUID) -> Facility:
    facility = await db.get(Facility, facility_id)
    if facility is None:
        raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    return facility


@router.post("/facilities", status_code=201, response_model=PlatformFacilityOut)
async def create_platform_facility(
    payload: PlatformFacilityCreate, db: AsyncSession = Depends(get_db)
) -> PlatformFacilityOut:
    try:
        facility = await onboarding.create_facility(db, **payload.model_dump())
    except onboarding.OnboardingError as exc:
        raise _refused(exc) from exc
    return _facility_out(facility, has_admin=False, has_setup=False)


@router.patch("/facilities/{facility_id}", response_model=PlatformFacilityOut)
async def update_platform_facility(
    facility_id: uuid.UUID,
    payload: PlatformFacilityUpdate,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles("superadmin")),
) -> PlatformFacilityOut:
    facility = await _facility(db, facility_id)
    changes = payload.model_dump(exclude_unset=True)
    try:
        await onboarding.update_facility(db, facility, changes)
    except onboarding.OnboardingError as exc:
        raise _refused(exc) from exc
    if "is_active" in changes:
        log.info(
            "facility status updated",
            extra={
                "facility_id": str(facility.id),
                "is_active": facility.is_active,
                "updated_by": getattr(user, "sub", None),
            },
        )
    admin_ids, setup_ids = await onboarding.facility_onboarding_flags(db, [facility.id])
    return _facility_out(
        facility, has_admin=facility.id in admin_ids, has_setup=facility.id in setup_ids
    )


@router.get("/facilities/{facility_id}/admins", response_model=list[PlatformFacilityAdminOut])
async def list_platform_facility_admins(
    facility_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
) -> list[PlatformFacilityAdminOut]:
    """Read-only list of appointed administrators for a facility.

    Role assignments live in Keycloak rather than the Postgres users table, so
    we query Keycloak users holding the `admin` realm role and intersect with
    `users.facility_id == facility_id`. General hospital staff (doctors, nurses,
    receptionists, etc.) and clinical data are never returned.
    """
    await _facility(db, facility_id)
    kc_admins = await KeycloakAdmin().list_users_with_role("admin")
    kc_by_sub = {u["id"]: u for u in kc_admins}
    if not kc_by_sub:
        return []
    rows = (
        await db.execute(
            select(User)
            .where(User.facility_id == facility_id, User.keycloak_sub.in_(kc_by_sub.keys()))
            .order_by(User.created_at.asc(), User.id.asc())
        )
    ).scalars().all()
    return [
        PlatformFacilityAdminOut(
            id=row.id,
            username=row.username,
            full_name=row.full_name,
            email=row.email,
            is_active=bool(row.is_active and kc_by_sub[row.keycloak_sub]["enabled"]),
            created_at=row.created_at,
        )
        for row in rows
    ]


@router.post("/facilities/{facility_id}/admins", status_code=201)
async def create_platform_facility_admin(
    facility_id: uuid.UUID, payload: PlatformAdminCreate, db: AsyncSession = Depends(get_db)
) -> dict:
    """Create the facility's first administrator or an additional recovery administrator.

    Keycloak first (the identity source of truth, as in users/router.create_user),
    then the users row at that facility. Regular staff accounts are still created by
    the facility's own admin via /admin/users.
    """
    facility = await _facility(db, facility_id)
    if not facility.is_active:
        raise HTTPException(409, {"code": "facility_inactive", "message": "This facility is inactive"})
    if (await db.execute(select(User.id).where(User.username == payload.username))).first() is not None:
        raise HTTPException(409, {"code": "username_in_use", "message": f"Username '{payload.username}' already exists"})
    sub = await KeycloakAdmin().create_user(
        username=payload.username, full_name=payload.full_name, email=payload.email,
        temporary_password=payload.temporary_password, roles=["admin"],
    )
    user = User(
        keycloak_sub=sub, username=payload.username, full_name=payload.full_name, email=payload.email,
        facility_id=facility.id, is_active=True,
    )
    db.add(user)
    await db.flush()
    return {"id": str(user.id), "username": user.username, "facility_id": str(facility.id), "roles": ["admin"]}


@router.post("/facilities/{facility_id}/copy-setup")
async def copy_platform_facility_setup(
    facility_id: uuid.UUID, payload: PlatformCopySetup, db: AsyncSession = Depends(get_db)
) -> dict:
    target = await _facility(db, facility_id)
    source = await _facility(db, payload.source_facility_id)
    author = await onboarding.earliest_staff(db, target.id)
    if author is None:
        raise HTTPException(409, {"code": "no_admin", "message": "Create the facility's admin first: the tariff names who set it"})
    try:
        counts = await onboarding.copy_setup(
            db, source=source, target=target, author_id=author.id,
            today=datetime.now(ZoneInfo(target.timezone)).date(),
        )
    except onboarding.OnboardingError as exc:
        raise _refused(exc) from exc
    return {"facility_id": str(target.id), "copied_from": str(source.id), **counts}


# =============================================================================
# Control-room officers (realm role `monitor`, docs/control-room-design-2026-10-10.md)
# =============================================================================

class MonitorAreaIn(BaseModel):
    state_code: str = Field(min_length=2, max_length=5)
    #: Omit for the whole state.
    district: str | None = Field(default=None, min_length=1, max_length=100)

    @field_validator("state_code")
    @classmethod
    def _validate_state_code(cls, value: str) -> str:
        return geo.normalize_state_code(value)


#: A control-room login names a person or an office ("patna.cmo"), never a
#: bare number: "86496" was accepted and read as nobody in the officer list.
OfficerUsername = Annotated[
    str,
    Field(
        min_length=3,
        max_length=100,
        pattern=r"^[A-Za-z][A-Za-z0-9._-]*[A-Za-z0-9]$",
        description="Starts with a letter, e.g. patna.cmo; letters, digits, . _ - only.",
    ),
]


class PlatformMonitorCreate(MonitorAreaIn):
    username: OfficerUsername
    full_name: str = Field(min_length=1, max_length=200)
    email: EmailStr | None = None
    temporary_password: str = Field(min_length=8, repr=False)


class MonitorScopeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    keycloak_sub: str
    username: str
    state_code: str
    district: str | None


class MonitorOfficerOut(BaseModel):
    keycloak_sub: str
    username: str
    full_name: str | None = None
    email: str | None = None
    enabled: bool = True
    scopes: list[MonitorScopeOut] = Field(default_factory=list)


class MonitorOfficerStatusUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool


async def _grant(
    db: AsyncSession, *, sub: str, username: str, area: MonitorAreaIn, granted_by: str
) -> MonitorScope:
    state_code = geo.normalize_state_code(area.state_code)
    district = area.district.strip() if area.district else None
    clash = await db.execute(
        select(MonitorScope.id).where(
            MonitorScope.keycloak_sub == sub,
            MonitorScope.state_code == state_code,
            MonitorScope.district.is_(None) if district is None else MonitorScope.district == district,
        )
    )
    if clash.first() is not None:
        raise HTTPException(409, {"code": "monitor_scope_exists", "message": "This area is already granted"})
    scope = MonitorScope(
        id=uuid.uuid4(), keycloak_sub=sub, username=username, state_code=state_code,
        district=district, granted_by_sub=granted_by,
    )
    db.add(scope)
    await db.flush()
    return scope


@router.get("/monitors", response_model=list[MonitorOfficerOut])
async def list_monitor_officers(db: AsyncSession = Depends(get_db)) -> list[MonitorOfficerOut]:
    """List every control-room officer (Keycloak `monitor` role) joined with their granted scopes.

    Includes 0-scope and disabled officers so removing an officer's last area or
    creating a `monitor` account directly in Keycloak never orphans them.
    """
    kc_officers = await KeycloakAdmin(realm=get_settings().keycloak_monitor_realm).list_users_with_role("monitor")
    scope_rows = (
        await db.execute(
            select(MonitorScope).order_by(
                MonitorScope.username,
                MonitorScope.state_code,
                MonitorScope.district.nulls_first(),
            )
        )
    ).scalars().all()
    scopes_by_sub: dict[str, list[MonitorScopeOut]] = {}
    for row in scope_rows:
        scopes_by_sub.setdefault(row.keycloak_sub, []).append(MonitorScopeOut.model_validate(row))

    officers: list[MonitorOfficerOut] = []
    seen_subs: set[str] = set()
    for kc_user in kc_officers:
        sub = kc_user["id"]
        seen_subs.add(sub)
        officers.append(
            MonitorOfficerOut(
                keycloak_sub=sub,
                username=kc_user["username"],
                full_name=kc_user["full_name"],
                email=kc_user["email"],
                enabled=kc_user["enabled"],
                scopes=scopes_by_sub.get(sub, []),
            )
        )

    # Preserve visibility of any stale DB grants whose Keycloak account was deleted or de-roled.
    for sub, scopes in scopes_by_sub.items():
        if sub in seen_subs or not scopes:
            continue
        officers.append(
            MonitorOfficerOut(
                keycloak_sub=sub,
                username=scopes[0].username,
                full_name=None,
                email=None,
                enabled=False,
                scopes=scopes,
            )
        )

    officers.sort(key=lambda item: (item.username.lower(), item.keycloak_sub))
    return officers


@router.post("/monitors", status_code=201, response_model=MonitorScopeOut)
async def create_platform_monitor(
    payload: PlatformMonitorCreate,
    user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> MonitorScopeOut:
    """A state or district officer: a Keycloak account with only the monitor
    role, and no users row, because they work for no hospital."""
    # Officers sign in to the control room's own realm in production, never the
    # hospital staff realm (docs/control-room-design-2026-10-10.md, Deployment).
    sub = await KeycloakAdmin(realm=get_settings().keycloak_monitor_realm).create_user(
        username=payload.username, full_name=payload.full_name, email=payload.email,
        temporary_password=payload.temporary_password, roles=["monitor"],
    )
    scope = await _grant(db, sub=sub, username=payload.username, area=payload, granted_by=user.sub)
    return MonitorScopeOut.model_validate(scope)


@router.post("/monitors/{keycloak_sub}/scopes", status_code=201, response_model=MonitorScopeOut)
async def add_monitor_scope(
    keycloak_sub: str,
    payload: MonitorAreaIn,
    user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> MonitorScopeOut:
    existing = (
        await db.execute(select(MonitorScope).where(MonitorScope.keycloak_sub == keycloak_sub).limit(1))
    ).scalar_one_or_none()
    if existing is not None:
        username = existing.username
    else:
        kc_user = await KeycloakAdmin(
            realm=get_settings().keycloak_monitor_realm
        ).get_user_with_role(keycloak_sub, "monitor", forbid_roles=("superadmin",))
        if kc_user is None:
            raise HTTPException(404, {"code": "monitor_not_found", "message": "No such control-room account"})
        username = kc_user["username"]
    scope = await _grant(db, sub=keycloak_sub, username=username, area=payload, granted_by=user.sub)
    return MonitorScopeOut.model_validate(scope)


@router.patch("/monitors/{keycloak_sub}", response_model=MonitorOfficerOut)
async def update_monitor_officer_status(
    keycloak_sub: str,
    payload: MonitorOfficerStatusUpdate,
    user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> MonitorOfficerOut:
    """Enable or disable a control-room officer account in Keycloak."""
    kc = KeycloakAdmin(realm=get_settings().keycloak_monitor_realm)
    kc_user = await kc.get_user_with_role(keycloak_sub, "monitor", forbid_roles=("superadmin",))
    if kc_user is None:
        raise HTTPException(404, {"code": "monitor_not_found", "message": "No such control-room account"})
    await kc.set_enabled(keycloak_sub, payload.enabled)
    log.info(
        "monitor officer status updated",
        extra={"monitor_sub": keycloak_sub, "enabled": payload.enabled, "updated_by": user.sub},
    )
    scope_rows = (
        await db.execute(
            select(MonitorScope)
            .where(MonitorScope.keycloak_sub == keycloak_sub)
            .order_by(MonitorScope.state_code, MonitorScope.district.nulls_first())
        )
    ).scalars().all()
    return MonitorOfficerOut(
        keycloak_sub=kc_user["id"],
        username=kc_user["username"],
        full_name=kc_user["full_name"],
        email=kc_user["email"],
        enabled=payload.enabled,
        scopes=[MonitorScopeOut.model_validate(row) for row in scope_rows],
    )


@router.delete("/monitors/scopes/{scope_id}", status_code=204)
async def remove_monitor_scope(
    scope_id: uuid.UUID,
    user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Grants are platform-wide, like facilities: the superadmin is the scope."""
    scope = await db.get(MonitorScope, scope_id)
    if scope is None:
        raise HTTPException(404, {"code": "monitor_scope_not_found", "message": "No such grant"})
    log.info(
        "monitor scope removed",
        extra={"scope_id": str(scope.id), "monitor_sub": scope.keycloak_sub, "removed_by": user.sub},
    )
    await db.delete(scope)
    await db.flush()


# =============================================================================
# Platform-wide DPDP Consent Managers registry
# =============================================================================


@router.get("/consent-managers", response_model=list[ConsentManagerOut])
async def list_platform_consent_managers(
    is_active: bool | None = None,
    db: AsyncSession = Depends(get_db),
) -> list[ConsentManagerOut]:
    """List platform-wide DPDP consent managers."""
    rows = await dpdp_service.list_consent_managers(db, is_active=is_active)
    return [ConsentManagerOut.model_validate(row) for row in rows]


@router.post("/consent-managers", status_code=201, response_model=ConsentManagerOut)
async def create_platform_consent_manager(
    payload: ConsentManagerCreate,
    user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> ConsentManagerOut:
    """Register a global DPDP consent manager (superadmin-only)."""
    try:
        row = await dpdp_service.create_consent_manager(db, payload=payload)
    except dpdp_service.ConsentManagerConflict as exc:
        raise HTTPException(409, {"code": exc.code, "message": "Consent manager registration ID already exists"}) from exc
    log.info(
        "consent manager created",
        extra={
            "manager_id": str(row.id),
            "cm_registration_id": row.cm_registration_id,
            "created_by": user.sub,
        },
    )
    return ConsentManagerOut.model_validate(row)


@router.patch("/consent-managers/{manager_id}", response_model=ConsentManagerOut)
async def update_platform_consent_manager(
    manager_id: uuid.UUID,
    payload: ConsentManagerUpdate,
    user: AuthUser = Depends(require_roles("superadmin")),
    db: AsyncSession = Depends(get_db),
) -> ConsentManagerOut:
    """Update or toggle a global DPDP consent manager (superadmin-only)."""
    try:
        row = await dpdp_service.update_consent_manager(
            db,
            manager_id=manager_id,
            payload=payload,
        )
    except dpdp_service.ConsentManagerNotFound:
        raise HTTPException(404, {"code": "consent_manager_not_found", "message": "Consent manager not found"}) from None
    log.info(
        "consent manager updated",
        extra={
            "manager_id": str(row.id),
            "is_active": row.is_active,
            "updated_by": user.sub,
        },
    )
    return ConsentManagerOut.model_validate(row)
