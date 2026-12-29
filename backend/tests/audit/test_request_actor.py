"""The audit trail names the person who acted, on every route.

QA 30 Dec 2026: a nurse reported a machine as down and the trail showed the
admin who had once registered it, because the route never set the request's
audit actor and the row's `created_by` was taken instead. Laundry and meal
changes showed no name at all.
"""

import contextvars
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.audit.context import get_current_actor
from app.audit.models import AuditLog
from app.auth.deps import AuthUser, get_current_db_user
from app.equipment import router as equipment_router
from tests.test_equipment import _register, _setup, _status

pytestmark = pytest.mark.asyncio


def _request(address="10.0.0.7"):
    return SimpleNamespace(headers={"x-device-id": "ward-pc-2"}, client=SimpleNamespace(host=address))


async def _sign_in(db, user_id, role):
    from app.users.models import User

    sub = await db.scalar(select(User.keycloak_sub).where(User.id == user_id))
    return await get_current_db_user(AuthUser(sub=sub, username=role, roles=[role]), db, _request())


async def _rows(db, resource_type):
    return (await db.execute(select(AuditLog).where(AuditLog.resource_type == resource_type))).scalars().all()


async def test_a_change_is_recorded_under_the_person_who_made_it_not_the_creator(db):
    _facility, admin, nurse = await _setup(db)
    machine = await _register(db, admin)
    before = {row.id for row in await _rows(db, "equipment")}

    signed_in = await _sign_in(db, nurse.id, "nurse")
    await _status(db, signed_in, machine.id, "down", "Oxygen sensor fault")

    changes = [row for row in await _rows(db, "equipment") if row.id not in before]
    assert changes
    assert {(row.user_id, row.role, str(row.ip_address), row.device_id) for row in changes} == {
        (nurse.id, "nurse", "10.0.0.7", "ward-pc-2")
    }
    events = [row for row in await _rows(db, "equipment_status_events") if row.user_id is not None]
    assert [row.user_id for row in events] == [nurse.id]


async def test_an_update_outside_a_request_never_names_the_creator(db):
    _facility, admin, _nurse = await _setup(db)
    machine = await _register(db, admin)
    row = await db.get(equipment_router.Equipment, machine.id)
    before = {entry.id for entry in await _rows(db, "equipment")}

    async def _job():
        assert get_current_actor() is None
        row.updated_by = None
        row.status_reason = "Changed by a nightly job"
        await db.flush()

    await contextvars.copy_context().run(_job)

    changes = [entry for entry in await _rows(db, "equipment") if entry.id not in before]
    assert [entry.user_id for entry in changes] == [None]


async def test_the_address_is_optional_when_the_dependency_is_called_by_hand(db):
    _facility, admin, _nurse = await _setup(db)
    from app.users.models import User

    sub = await db.scalar(select(User.keycloak_sub).where(User.id == admin.id))
    user = await get_current_db_user(AuthUser(sub=sub, username="a", roles=["admin"]), db)
    actor = get_current_actor()
    assert user.id == admin.id
    assert (actor.user_id, actor.role, actor.ip_address) == (admin.id, "admin", None)
    assert isinstance(actor.user_id, uuid.UUID)
