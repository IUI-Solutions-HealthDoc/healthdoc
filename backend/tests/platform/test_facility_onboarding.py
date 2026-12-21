"""A superadmin brings a second facility into the deployment.

Create it, give it its first admin, copy another facility's setup. Each step
refuses to run twice, and an HFR id may name one facility only, or an ABDM
callback addressed to it would be ambiguous.
"""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal

import pytest
import sqlalchemy as sa

from app.billing.models import ChargeMaster
from app.platform import onboarding
from app.users.models import Facility, User

pytestmark = pytest.mark.asyncio
TODAY = date(2026, 10, 6)


def _code() -> str:
    return f"T{uuid.uuid4().hex[:8].upper()}"


async def _facility(db, **change) -> Facility:
    return await onboarding.create_facility(
        db, **{"code": _code(), "name": "Second Hospital", "state_code": "BR", "timezone": "Asia/Kolkata",
               "ownership": "private", "hfr_facility_id": None, **change}
    )


async def _staff(db, facility: Facility) -> User:
    user = User(id=uuid.uuid4(), keycloak_sub=f"sub-{uuid.uuid4()}", username=f"u{uuid.uuid4().hex[:8]}",
                full_name="First Admin", facility_id=facility.id, is_active=True)
    db.add(user)
    await db.flush()
    return user


@pytest.fixture
async def source(db) -> Facility:
    facility = await _facility(db, name="First Hospital")
    author = await _staff(db, facility)
    department = uuid.uuid4()
    await db.execute(sa.text("INSERT INTO departments (id, name, code, facility_id) VALUES (:id, 'Radiology', 'RAD', :f)"),
                     {"id": department, "f": facility.id})
    await db.execute(sa.text("INSERT INTO rooms (id, department_id, room_number) VALUES (:id, :d, 'R1')"),
                     {"id": uuid.uuid4(), "d": department})
    await db.execute(sa.text("INSERT INTO wards (id, name, department_id, facility_id) VALUES (:id, 'General', :d, :f)"),
                     {"id": uuid.uuid4(), "d": department, "f": facility.id})
    await db.execute(sa.text("INSERT INTO stock_locations (id, name, location_type, department_id, facility_id) "
                             "VALUES (:id, 'Main store', 'central', NULL, :f)"), {"id": uuid.uuid4(), "f": facility.id})
    for code, price, frm, to in (("XRAY-CHEST", "450.00", date(2026, 1, 1), None),
                                 ("OLD-FEE", "100.00", date(2025, 1, 1), date(2025, 12, 31))):
        db.add(ChargeMaster(id=uuid.uuid4(), facility_id=facility.id, charge_code=code, description=code,
                            charge_category="radiology", unit_price=Decimal(price), effective_from=frm,
                            effective_to=to, is_active=True, created_by=author.id))
    await db.flush()
    return facility


async def test_a_facility_is_created_with_its_hfr_id(db):
    facility = await _facility(db, hfr_facility_id="IN2710009999")
    assert facility.is_active and facility.hfr_facility_id == "IN2710009999"


@pytest.mark.parametrize("change,code", [
    ({"code": "has space"}, "invalid_code"),
    ({"state_code": "XX"}, "invalid_state_code"),
    ({"state_code": "PUNJAB"}, "invalid_state_code"),
    ({"hfr_facility_id": "2710009999"}, "invalid_hfr_id"),
    ({"timezone": "Mars/Olympus"}, "invalid_timezone"),
])
async def test_a_malformed_facility_is_refused(db, change, code):
    with pytest.raises(onboarding.OnboardingError) as refused:
        await _facility(db, **change)
    assert refused.value.code == code


async def test_an_hfr_id_names_one_facility_only(db):
    first = await _facility(db, hfr_facility_id="IN2710008888")
    with pytest.raises(onboarding.OnboardingError, match="HFR id"):
        await _facility(db, hfr_facility_id="IN2710008888")
    second = await _facility(db)
    with pytest.raises(onboarding.OnboardingError, match="HFR id"):
        await onboarding.update_facility(db, second, {"hfr_facility_id": "IN2710008888"})
    await onboarding.update_facility(db, first, {"hfr_facility_id": "IN2710008888"})  # its own is fine


async def test_setup_is_copied_with_departments_repointed_and_todays_tariff(db, source):
    target = await _facility(db)
    admin = await _staff(db, target)
    counts = await onboarding.copy_setup(db, source=source, target=target, author_id=admin.id, today=TODAY)
    assert counts == {"departments": 1, "rooms": 1, "wards": 1, "stock_locations": 1, "tariff_rows": 1}
    department = (await db.execute(sa.text("SELECT id FROM departments WHERE facility_id = :f"),
                                   {"f": target.id})).scalar_one()
    ward = (await db.execute(sa.text("SELECT department_id FROM wards WHERE facility_id = :f"),
                             {"f": target.id})).scalar_one()
    room = (await db.execute(sa.text("SELECT department_id FROM rooms WHERE department_id = :d"),
                             {"d": department})).scalar_one()
    assert ward == room == department, "copies point at the copied department, not the source's"
    tariff = (await db.execute(sa.select(ChargeMaster).where(ChargeMaster.facility_id == target.id))).scalars().all()
    assert [(t.charge_code, t.unit_price, t.effective_from, t.created_by) for t in tariff] == [
        ("XRAY-CHEST", Decimal("450.00"), TODAY, admin.id)
    ], "only the tariff in force, authored by the new facility's admin"


async def test_setup_is_never_copied_twice_or_onto_itself(db, source):
    target = await _facility(db)
    admin = await _staff(db, target)
    await onboarding.copy_setup(db, source=source, target=target, author_id=admin.id, today=TODAY)
    with pytest.raises(onboarding.OnboardingError) as twice:
        await onboarding.copy_setup(db, source=source, target=target, author_id=admin.id, today=TODAY)
    assert twice.value.code == "setup_exists"
    with pytest.raises(onboarding.OnboardingError) as itself:
        await onboarding.copy_setup(db, source=source, target=source, author_id=admin.id, today=TODAY)
    assert itself.value.code == "same_facility"


async def test_the_copy_author_is_the_facilitys_first_account(db):
    target = await _facility(db)
    assert await onboarding.earliest_staff(db, target.id) is None
    admin = await _staff(db, target)
    later = await _staff(db, target)
    await db.execute(sa.text("UPDATE users SET created_at = created_at + interval '1 minute' WHERE id = :id"),
                     {"id": later.id})
    assert (await onboarding.earliest_staff(db, target.id)).id == admin.id


async def test_facility_metadata_ownership_name_hi_type_and_status_round_trip(db):
    from app.platform import router as platform_router

    created = await platform_router.create_platform_facility(
        platform_router.PlatformFacilityCreate(
            code=_code(),
            name="  City General Hospital  ",
            name_hi="  सिटी जनरल अस्पताल  ",
            state_code="pb",
            district="  Ludhiana  ",
            facility_type="  hospital  ",
            ownership="government",
            hfr_facility_id="IN0910098765",
        ),
        db=db,
    )
    assert created.name == "City General Hospital"
    assert created.name_hi == "सिटी जनरल अस्पताल"
    assert created.state_code == "PB"
    assert created.district == "Ludhiana"
    assert created.facility_type == "hospital"
    assert created.ownership == "government"
    assert created.is_active is True

    updated = await platform_router.update_platform_facility(
        created.id,
        platform_router.PlatformFacilityUpdate(
            name="City General Medical Centre",
            name_hi="सिटी मेडिकल सेंटर",
            district="Amritsar",
            facility_type="district_hospital",
            ownership="private",
            is_active=False,
        ),
        db=db,
    )
    assert updated.name == "City General Medical Centre"
    assert updated.name_hi == "सिटी मेडिकल सेंटर"
    assert updated.district == "Amritsar"
    assert updated.facility_type == "district_hospital"
    assert updated.ownership == "private"
    assert updated.is_active is False

    reactivated = await platform_router.update_platform_facility(
        created.id,
        platform_router.PlatformFacilityUpdate(is_active=True, name_hi="", district="  "),
        db=db,
    )
    assert reactivated.is_active is True
    assert reactivated.name_hi is None
    assert reactivated.district is None


async def test_keycloak_password_policy_400_returns_422_not_502(monkeypatch):
    import httpx
    from fastapi import HTTPException

    from app.users.service import KeycloakAdmin

    class _FakeResp:
        def __init__(self, status_code: int, body: dict):
            self.status_code = status_code
            self._body = body
            self.text = str(body)
            self.headers = {}

        def json(self):
            return self._body

    class _FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, **kwargs):
            if url.endswith("/token"):
                return _FakeResp(200, {"access_token": "tok"})
            return _FakeResp(400, {"errorMessage": "Password policy not met"})

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: _FakeClient())

    with pytest.raises(HTTPException) as exc:
        await KeycloakAdmin().create_user(
            username="cmo.test",
            full_name="Some Admin",
            email="test@example.com",
            temporary_password="weakpassword",
            roles=["monitor"],
        )
    assert exc.value.status_code == 422
    assert exc.value.detail["code"] == "password_policy_violation"


async def test_onboarding_flags_and_recovery_admin_creation(db, monkeypatch):
    from unittest.mock import AsyncMock

    from sqlalchemy import text

    from app.auth.deps import AuthUser
    from app.platform import router as platform_router
    from app.users.service import KeycloakAdmin

    created = await platform_router.create_platform_facility(
        platform_router.PlatformFacilityCreate(
            code=f"OB{uuid.uuid4().hex[:5].upper()}",
            name="Onboarding Flag Hospital",
            state_code="DL",
            district="New Delhi",
        ),
        db=db,
    )
    assert created.has_admin is False
    assert created.has_setup is False

    # Create first admin, then a recovery/additional admin intentionally
    subs = iter([f"kc-sub-1-{uuid.uuid4().hex[:6]}", f"kc-sub-2-{uuid.uuid4().hex[:6]}"])
    monkeypatch.setattr(KeycloakAdmin, "create_user", AsyncMock(side_effect=lambda **kw: next(subs)))

    first = await platform_router.create_platform_facility_admin(
        created.id,
        platform_router.PlatformAdminCreate(
            username=f"adm1_{uuid.uuid4().hex[:5]}",
            full_name="First Admin",
            temporary_password="StrongPassword!123",
        ),
        db=db,
    )
    assert first["roles"] == ["admin"]

    listed = await platform_router.list_platform_facilities(
        _user=AuthUser(sub="sa", roles=["superadmin"]),
        db=db,
        search="Onboarding Flag Hospital",
        page=1,
        page_size=20,
    )
    assert listed.total == 1
    assert listed.items[0].has_admin is True
    assert listed.items[0].has_setup is False

    recovery = await platform_router.create_platform_facility_admin(
        created.id,
        platform_router.PlatformAdminCreate(
            username=f"adm2_{uuid.uuid4().hex[:5]}",
            full_name="Recovery Admin",
            temporary_password="StrongPassword!456",
        ),
        db=db,
    )
    assert recovery["roles"] == ["admin"]

    await db.execute(
        text("INSERT INTO departments (id, name, code, facility_id, is_active) VALUES (:id, 'OPD', 'OPD', :f, true)"),
        {"id": uuid.uuid4(), "f": created.id},
    )
    await db.flush()
    listed_after = await platform_router.list_platform_facilities(
        _user=AuthUser(sub="sa", roles=["superadmin"]),
        db=db,
        search="Onboarding Flag Hospital",
        page=1,
        page_size=20,
    )
    assert listed_after.items[0].has_admin is True
    assert listed_after.items[0].has_setup is True


async def test_list_platform_facility_admins_returns_only_admin_role_users(db, monkeypatch):
    from fastapi import HTTPException

    from app.platform import router as platform_router

    facility_a = await _facility(db, name="Alpha Hospital")
    facility_b = await _facility(db, name="Beta Hospital")

    active_admin = User(
        id=uuid.uuid4(),
        keycloak_sub=f"kc-adm-active-{uuid.uuid4().hex[:6]}",
        username=f"adm_active_{uuid.uuid4().hex[:5]}",
        full_name="Active Admin",
        email="active.admin@alpha.test",
        mobile="9876543210",
        employee_id="EMP001",
        facility_id=facility_a.id,
        is_active=True,
    )
    disabled_kc_admin = User(
        id=uuid.uuid4(),
        keycloak_sub=f"kc-adm-disabled-{uuid.uuid4().hex[:6]}",
        username=f"adm_disabled_{uuid.uuid4().hex[:5]}",
        full_name="Disabled Admin",
        email=None,
        facility_id=facility_a.id,
        is_active=True,
    )
    regular_doctor = User(
        id=uuid.uuid4(),
        keycloak_sub=f"kc-doc-{uuid.uuid4().hex[:6]}",
        username=f"dr_general_{uuid.uuid4().hex[:5]}",
        full_name="General Doctor",
        facility_id=facility_a.id,
        is_active=True,
    )
    other_facility_admin = User(
        id=uuid.uuid4(),
        keycloak_sub=f"kc-adm-beta-{uuid.uuid4().hex[:6]}",
        username=f"adm_beta_{uuid.uuid4().hex[:5]}",
        full_name="Beta Admin",
        facility_id=facility_b.id,
        is_active=True,
    )
    db.add_all([active_admin, disabled_kc_admin, regular_doctor, other_facility_admin])
    await db.flush()

    class _Keycloak:
        def __init__(self, realm=None):
            assert realm is None  # hospital staff realm

        async def list_users_with_role(self, role):
            assert role == "admin"
            return [
                {"id": active_admin.keycloak_sub, "username": active_admin.username, "full_name": "Active Admin", "email": active_admin.email, "enabled": True},
                {"id": disabled_kc_admin.keycloak_sub, "username": disabled_kc_admin.username, "full_name": "Disabled Admin", "email": None, "enabled": False},
                {"id": other_facility_admin.keycloak_sub, "username": other_facility_admin.username, "full_name": "Beta Admin", "email": None, "enabled": True},
            ]

    monkeypatch.setattr(platform_router, "KeycloakAdmin", _Keycloak)

    admins = await platform_router.list_platform_facility_admins(facility_a.id, db=db)
    by_username = {a.username: a for a in admins}
    assert set(by_username) == {active_admin.username, disabled_kc_admin.username}
    assert by_username[active_admin.username].is_active is True
    assert by_username[disabled_kc_admin.username].is_active is False
    # Exact minimal field set: never expose mobile, employee_id, designation, department_id, etc.
    assert set(by_username[active_admin.username].model_dump()) == {
        "id", "username", "full_name", "email", "is_active", "created_at",
    }

    with pytest.raises(HTTPException) as missing:
        await platform_router.list_platform_facility_admins(uuid.uuid4(), db=db)
    assert missing.value.status_code == 404


async def test_keycloak_admin_role_helpers_parse_and_filter_roles(monkeypatch):
    import httpx

    from app.users.service import KeycloakAdmin

    class _FakeResp:
        def __init__(self, status_code: int, body):
            self.status_code = status_code
            self._body = body
            self.text = str(body)

        def json(self):
            return self._body

    class _FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, **kwargs):
            return _FakeResp(200, {"access_token": "tok"})

        async def get(self, url, **kwargs):
            if url.endswith("/roles/monitor/users"):
                return _FakeResp(
                    200,
                    [
                        {"id": "u-1", "username": "cmo.one", "firstName": "Patna", "lastName": "-", "email": " ", "enabled": True},
                        {"id": "u-2", "username": "cmo.two", "firstName": "Riya", "lastName": "Sen", "email": "riya@gov.in", "enabled": False},
                    ],
                )
            if url.endswith("/users/u-super"):
                return _FakeResp(200, {"id": "u-super", "username": "dev.superadmin", "firstName": "Super", "lastName": "Admin", "enabled": True})
            if url.endswith("/users/u-super/role-mappings/realm"):
                return _FakeResp(200, [{"name": "monitor"}, {"name": "superadmin"}])
            if url.endswith("/users/u-mon"):
                return _FakeResp(200, {"id": "u-mon", "username": "cmo.mon", "firstName": "Mon", "lastName": "One", "enabled": True})
            if url.endswith("/users/u-mon/role-mappings/realm"):
                return _FakeResp(200, [{"name": "monitor"}])
            return _FakeResp(404, {})

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: _FakeClient())

    listed = await KeycloakAdmin().list_users_with_role("monitor")
    assert listed == [
        {"id": "u-1", "username": "cmo.one", "full_name": "Patna", "email": None, "enabled": True},
        {"id": "u-2", "username": "cmo.two", "full_name": "Riya Sen", "email": "riya@gov.in", "enabled": False},
    ]
    assert await KeycloakAdmin().get_user_with_role("u-super", "monitor", forbid_roles=("superadmin",)) is None
    mon = await KeycloakAdmin().get_user_with_role("u-mon", "monitor", forbid_roles=("superadmin",))
    assert mon is not None and mon["username"] == "cmo.mon"


async def test_platform_locations_and_state_code_validation_and_facility_filters(db):
    from pydantic import ValidationError
    from sqlalchemy import text

    from app.auth.deps import AuthUser
    from app.platform import router as platform_router

    # Invalid codes rejected on both facility create and monitor area schemas; lowercase valid codes normalized.
    with pytest.raises(ValidationError):
        platform_router.PlatformFacilityCreate(code="BAD1", name="Bad", state_code="ZZ")
    with pytest.raises(ValidationError):
        platform_router.MonitorAreaIn(state_code="PUNJAB", district=None)
    area = platform_router.MonitorAreaIn(state_code="br", district="Patna")
    assert area.state_code == "BR"

    # Seed facilities in two states with distinct active/onboarding states and a custom legacy district.
    ready = await _facility(db, name="Ready Bihar Hospital", state_code="BR", district="Custom Legacy Block")
    await _staff(db, ready)
    await db.execute(
        text("INSERT INTO departments (id, name, code, facility_id, is_active) VALUES (:id, 'OPD', 'OPD', :f, true)"),
        {"id": uuid.uuid4(), "f": ready.id},
    )
    needs_setup = await _facility(db, name="Pending Bihar Clinic", state_code="BR", district="Patna")
    inactive = await _facility(db, name="Closed Punjab Clinic", state_code="PB", district="Amritsar")
    inactive.is_active = False
    await db.flush()

    sa_user = AuthUser(sub="sa", roles=["superadmin"])
    locs = await platform_router.get_platform_locations(_user=sa_user, db=db)
    assert len(locs.states) == 36
    assert "BR" in locs.active_states and "PB" in locs.active_states
    br_entry = next(s for s in locs.states if s.code == "BR")
    assert br_entry.active is True
    assert "Patna" in br_entry.districts
    assert "Custom Legacy Block" in br_entry.districts

    br_all = await platform_router.list_platform_facilities(
        _user=sa_user, db=db, search=None, state_code="br", status=None, page=1, page_size=50,
    )
    assert {f.id for f in br_all.items} >= {ready.id, needs_setup.id}
    assert all(f.state_code == "BR" for f in br_all.items)
    assert br_all.counts is not None
    assert br_all.counts.needs_setup >= 1

    br_needs = await platform_router.list_platform_facilities(
        _user=sa_user, db=db, search="Bihar", state_code="BR", status="needs_setup", page=1, page_size=50,
    )
    assert [f.id for f in br_needs.items] == [needs_setup.id]
    assert br_needs.counts.all == 2
    assert br_needs.counts.active == 2
    assert br_needs.counts.needs_setup == 1
    assert br_needs.counts.inactive == 0

    pb_inactive = await platform_router.list_platform_facilities(
        _user=sa_user, db=db, search="Closed Punjab Clinic", state_code="PB", status="inactive", page=1, page_size=50,
    )
    assert [f.id for f in pb_inactive.items] == [inactive.id]
