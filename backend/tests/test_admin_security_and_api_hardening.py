"""Regression tests for admin security, tenancy, pagination, and API hardening."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from app.admissions.models import Ward
from app.audit.router import router as audit_router
from app.auth.deps import AuthUser, DbUser, get_current_db_user, get_current_user
from app.common.db import get_db
from app.departments.models import Department
from app.departments.router import router as departments_router
from app.dpdp.router import router as dpdp_router
from app.maintenance import service as maintenance_service
from app.maintenance.models import MachineMaintenanceLog
from app.outbox import service as outbox_service
from app.outbox.models import OutboxDeadLetter, OutboxEvent
from app.patients.router import router as patients_router
from app.platform.router import router as platform_router
from app.users import router as users_router
from app.users.models import Facility, User
from app.users.schemas import UserCreate
from app.wards.router import router as wards_router

pytestmark = pytest.mark.asyncio


async def _make_facility(db, *, code_prefix: str = "F") -> Facility:
    fac = Facility(
        id=uuid.uuid4(),
        code=f"{code_prefix}{uuid.uuid4().hex[:5].upper()}",
        name=f"Hospital {code_prefix}",
        state_code="BR",
    )
    db.add(fac)
    await db.flush()
    return fac


async def _make_user(
    db,
    facility_id: uuid.UUID,
    *,
    username: str | None = None,
    full_name: str = "Staff User",
    employee_id: str | None = None,
) -> User:
    u = User(
        id=uuid.uuid4(),
        keycloak_sub=f"sub-{uuid.uuid4().hex[:12]}",
        username=username or f"u{uuid.uuid4().hex[:8]}",
        full_name=full_name,
        employee_id=employee_id,
        facility_id=facility_id,
        is_active=True,
    )
    db.add(u)
    await db.flush()
    return u


def _client(db, *routers, actor: User | None = None, roles: list[str]) -> httpx.AsyncClient:
    async def override_db():
        yield db

    app = FastAPI()
    for r in routers:
        app.include_router(r)
    app.dependency_overrides[get_db] = override_db
    sub = actor.keycloak_sub if actor else "platform-superadmin-sub"
    uname = actor.username if actor else "dev.superadmin"
    app.dependency_overrides[get_current_user] = lambda: AuthUser(
        sub=sub, username=uname, roles=roles
    )
    if actor is not None:
        app.dependency_overrides[get_current_db_user] = lambda: DbUser(
            id=actor.id,
            keycloak_sub=actor.keycloak_sub,
            username=actor.username,
            facility_id=actor.facility_id,
            roles=roles,
        )
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    )


# ---------------------------------------------------------------------------
# Bug 1: Strict outbox tenant isolation (no NULL leakage or cross-tenant replay)
# ---------------------------------------------------------------------------


@pytest.mark.usefixtures("outbox_on")
async def test_outbox_strict_facility_isolation_hides_null_and_foreign_rows(db) -> None:
    fac_a = await _make_facility(db, code_prefix="OA")
    fac_b = await _make_facility(db, code_prefix="OB")

    await outbox_service.enqueue(
        db,
        aggregate_type="patient",
        aggregate_id=str(uuid.uuid4()),
        event_type="abha_linked",
        payload={"ok": True},
        facility_id=fac_a.id,
    )
    await outbox_service.enqueue(
        db,
        aggregate_type="patient",
        aggregate_id=str(uuid.uuid4()),
        event_type="abha_linked",
        payload={"ok": True},
        facility_id=fac_b.id,
    )
    await outbox_service.enqueue(
        db,
        aggregate_type="patient",
        aggregate_id=str(uuid.uuid4()),
        event_type="legacy_null",
        payload={"legacy": True},
        facility_id=None,
    )

    dl_a = OutboxDeadLetter(
        id=uuid.uuid4(),
        aggregate_type="patient",
        aggregate_id=uuid.uuid4(),
        facility_id=fac_a.id,
        event_type="failed_a",
        payload_redacted={},
        error_message="boom",
    )
    dl_null = OutboxDeadLetter(
        id=uuid.uuid4(),
        aggregate_type="patient",
        aggregate_id=uuid.uuid4(),
        facility_id=None,
        event_type="failed_null",
        payload_redacted={},
        error_message="legacy boom",
    )
    dl_b = OutboxDeadLetter(
        id=uuid.uuid4(),
        aggregate_type="patient",
        aggregate_id=uuid.uuid4(),
        facility_id=fac_b.id,
        event_type="failed_b",
        payload_redacted={},
        error_message="other boom",
    )
    db.add_all([dl_a, dl_null, dl_b])
    await db.flush()

    events_a = await outbox_service.list_events(db, facility_id=fac_a.id)
    assert len(events_a) == 1
    assert events_a[0].facility_id == fac_a.id

    dls_a = await outbox_service.list_dead_letters(db, facility_id=fac_a.id)
    assert [d.id for d in dls_a] == [dl_a.id]

    metrics_a = await outbox_service.get_metrics(db, facility_id=fac_a.id)
    assert metrics_a["total_events"] == 1
    assert metrics_a["dead_letter_count"] == 1

    # Cannot replay NULL-facility or foreign-facility dead letters
    with pytest.raises(ValueError):
        await outbox_service.replay_dead_letter(db, dl_null.id, facility_id=fac_a.id)
    with pytest.raises(ValueError):
        await outbox_service.replay_dead_letter(db, dl_b.id, facility_id=fac_a.id)

    # Can replay own-facility dead letter
    replayed = await outbox_service.replay_dead_letter(db, dl_a.id, facility_id=fac_a.id)
    assert replayed.facility_id == fac_a.id
    assert replayed.event_type == "failed_a"


# ---------------------------------------------------------------------------
# Bug 2 & Bug 11: Consent managers superadmin-only + GET /dpdp/dpo returns 200 null
# ---------------------------------------------------------------------------


async def test_consent_manager_writes_moved_to_platform_and_dpo_returns_200_null(db) -> None:
    fac = await _make_facility(db, code_prefix="DP")
    admin = await _make_user(db, fac.id, username="dp.admin")

    async with _client(db, dpdp_router, platform_router, actor=admin, roles=["admin"]) as client:
        # Bug 11: no active DPO returns 200 null instead of 404
        dpo_resp = await client.get("/dpdp/dpo")
        assert dpo_resp.status_code == 200
        assert dpo_resp.json() is None

        # Bug 2: facility admin can read /dpdp/consent-managers but cannot mutate via /dpdp or /platform
        list_resp = await client.get("/dpdp/consent-managers")
        assert list_resp.status_code == 200

        post_dpdp = await client.post(
            "/dpdp/consent-managers",
            json={"cm_registration_id": "CM-ADMIN-1", "name": "Attempt"},
        )
        assert post_dpdp.status_code == 405

        post_platform_as_admin = await client.post(
            "/platform/consent-managers",
            json={"cm_registration_id": "CM-ADMIN-1", "name": "Attempt"},
        )
        assert post_platform_as_admin.status_code == 403

    # Superadmin manages global consent managers on /platform/consent-managers
    async with _client(db, platform_router, roles=["superadmin"]) as sa_client:
        created = await sa_client.post(
            "/platform/consent-managers",
            json={
                "cm_registration_id": "CM-PLAT-001",
                "name": "National Consent Manager",
                "endpoint_url": "https://cm.india.example",
            },
        )
        assert created.status_code == 201, created.text
        cm_id = created.json()["id"]

        listed = await sa_client.get("/platform/consent-managers")
        assert listed.status_code == 200
        assert any(row["id"] == cm_id for row in listed.json())

        patched = await sa_client.patch(
            f"/platform/consent-managers/{cm_id}",
            json={"is_active": False},
        )
        assert patched.status_code == 200
        assert patched.json()["is_active"] is False


# ---------------------------------------------------------------------------
# Bug 4: Escaped SQL LIKE/ILIKE wildcards
# ---------------------------------------------------------------------------


async def test_sql_like_wildcards_are_escaped_in_users_and_maintenance(db) -> None:
    fac = await _make_facility(db, code_prefix="LK")
    admin = await _make_user(db, fac.id, username="lk.admin", full_name="Alice Normal", employee_id="EMP01")
    await _make_user(db, fac.id, username="emp_01", full_name="Bob Underscore", employee_id="EMP_01")

    class _Caller:
        def __init__(self, u: User) -> None:
            self.id = u.id
            self.facility_id = u.facility_id

    caller = _Caller(admin)

    # '%' must NOT act as wildcard matching all users
    pct = await users_router.list_users(caller, db=db, search="%")
    assert pct["items"] == []

    # '_' must match literal underscore only, NOT single-char wildcard
    under = await users_router.list_users(caller, db=db, search="_")
    assert [u["username"] for u in under["items"]] == ["emp_01"]

    # Maintenance log machine_id search
    dept = Department(
        id=uuid.uuid4(),
        facility_id=fac.id,
        name="Radiology",
        code="RAD",
        is_active=True,
    )
    db.add(dept)
    await db.flush()
    log_under = MachineMaintenanceLog(
        id=uuid.uuid4(),
        department_id=dept.id,
        machine_id="MRI_01",
        maintenance_type="preventive",
        performed_at=datetime.now(UTC),
        created_by=admin.id,
    )
    log_other = MachineMaintenanceLog(
        id=uuid.uuid4(),
        department_id=dept.id,
        machine_id="MRIX01",
        maintenance_type="preventive",
        performed_at=datetime.now(UTC),
        created_by=admin.id,
    )
    db.add_all([log_under, log_other])
    await db.flush()

    pct_logs, pct_total = await maintenance_service.list_maintenance_logs(
        db, facility_id=fac.id, machine_id="%"
    )
    assert pct_total == 0
    assert pct_logs == []

    exact_logs, exact_total = await maintenance_service.list_maintenance_logs(
        db, facility_id=fac.id, machine_id="MRI_01"
    )
    assert exact_total == 1
    assert [r.machine_id for r in exact_logs] == ["MRI_01"]


# ---------------------------------------------------------------------------
# Bug 5: Pagination bounds enforced via FastAPI Query validation
# ---------------------------------------------------------------------------


async def test_pagination_bounds_reject_invalid_values(db) -> None:
    fac = await _make_facility(db, code_prefix="PG")
    admin = await _make_user(db, fac.id, username="pg.admin")

    async with _client(
        db,
        users_router.router,
        departments_router,
        audit_router,
        patients_router,
        actor=admin,
        roles=["admin"],
    ) as client:
        for path in (
            "/users?page=0",
            "/users?page_size=0",
            "/users?page_size=9999",
            "/departments?page=-1",
            "/departments?page_size=500",
            "/departments/rooms?page=0",
            "/departments/rooms?page_size=500",
            "/audit/logs?page=0",
            "/audit/logs?page_size=500",
            f"/patients/{uuid.uuid4()}/access-history?limit=9999",
            f"/patients/{uuid.uuid4()}/access-history?offset=-1",
        ):
            resp = await client.get(path)
            assert resp.status_code == 422, f"Expected 422 for {path}, got {resp.status_code}"


# ---------------------------------------------------------------------------
# Bug 6 & Bug 16: Self-deactivation guard + structured username_taken 409
# ---------------------------------------------------------------------------


async def test_admin_cannot_deactivate_self_and_duplicate_username_is_structured(db) -> None:
    fac = await _make_facility(db, code_prefix="SD")
    admin = await _make_user(db, fac.id, username="self.admin")

    caller = DbUser(
        id=admin.id,
        keycloak_sub=admin.keycloak_sub,
        username=admin.username,
        facility_id=fac.id,
        roles=["admin"],
    )

    with pytest.raises(HTTPException) as self_exc:
        await users_router.deactivate_user(admin.id, caller, db=db)
    assert self_exc.value.status_code == 409
    assert self_exc.value.detail["code"] == "self_deactivation_not_allowed"

    with pytest.raises(HTTPException) as dup_exc:
        await users_router.create_user(
            UserCreate(
                username="self.admin",
                full_name="Duplicate Admin",
                roles=["nurse"],
                temporary_password="TempPassword123",
            ),
            caller,
            db=db,
        )
    assert dup_exc.value.status_code == 409
    assert isinstance(dup_exc.value.detail, dict)
    assert dup_exc.value.detail["code"] == "username_taken"


# ---------------------------------------------------------------------------
# Bug 8: POST /wards creation, duplicate guard, facility scoping & role gate
# ---------------------------------------------------------------------------


async def test_create_ward_endpoint(db) -> None:
    fac_a = await _make_facility(db, code_prefix="WA")
    fac_b = await _make_facility(db, code_prefix="WB")
    admin_a = await _make_user(db, fac_a.id, username="wa.admin")
    admin_b = await _make_user(db, fac_b.id, username="wb.admin")

    dept_a = Department(
        id=uuid.uuid4(), facility_id=fac_a.id, name="General Medicine", code="GM", is_active=True
    )
    dept_b = Department(
        id=uuid.uuid4(), facility_id=fac_b.id, name="Surgery", code="SRG", is_active=True
    )
    db.add_all([dept_a, dept_b])
    await db.flush()

    async with _client(db, wards_router, actor=admin_a, roles=["admin"]) as client_a:
        created = await client_a.post(
            "/wards",
            json={
                "name": "General Male Ward",
                "name_hi": "सामान्य पुरुष वार्ड",
                "department_id": str(dept_a.id),
                "ward_type": "general",
                "allowed_sex": "male",
                "min_age_years": 15,
                "max_age_years": 120,
            },
        )
        assert created.status_code == 201, created.text
        data = created.json()
        assert data["name"] == "General Male Ward"
        assert data["facility_id"] == str(fac_a.id)
        assert data["department_id"] == str(dept_a.id)

        # Case-insensitive duplicate active ward in same facility -> 409
        dup = await client_a.post("/wards", json={"name": "general male ward"})
        assert dup.status_code == 409
        assert dup.json()["detail"]["code"] == "ward_name_exists"

        # Foreign department -> 404
        foreign_dept = await client_a.post(
            "/wards",
            json={"name": "ICU", "department_id": str(dept_b.id)},
        )
        assert foreign_dept.status_code == 404

        # Invalid age range -> 422
        bad_age = await client_a.post(
            "/wards",
            json={"name": "Bad Age Ward", "min_age_years": 40, "max_age_years": 10},
        )
        assert bad_age.status_code == 422

    # Same ward name is allowed in another facility
    async with _client(db, wards_router, actor=admin_b, roles=["admin"]) as client_b:
        other = await client_b.post("/wards", json={"name": "General Male Ward"})
        assert other.status_code == 201

    # Non-admin role forbidden
    async with _client(db, wards_router, actor=admin_a, roles=["doctor"]) as doc_client:
        forbidden = await doc_client.post("/wards", json={"name": "Doctor Ward"})
        assert forbidden.status_code == 403
