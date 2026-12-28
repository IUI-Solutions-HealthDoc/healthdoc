"""The audit-site seed must never touch an installation with a real hospital."""
import re
import uuid
from pathlib import Path

import pytest

from app.patients.schemas import PatientSearchRequest
from app.users.models import Facility
from scripts import seed_audit_site as audit
from scripts.seed_demo_clinic import PEOPLE, demo_uhid


async def test_it_refuses_a_database_with_any_other_hospital(db):
    for code in (audit.FIRST_HOSPITAL, audit.SECOND_HOSPITAL):
        db.add(Facility(id=uuid.uuid4(), code=code, name=code, state_code="DL"))
    await db.flush()
    await audit.refuse_if_in_use(db)

    db.add(Facility(id=uuid.uuid4(), code="REAL01", name="A real hospital", state_code="MH"))
    await db.flush()
    with pytest.raises(SystemExit, match="REAL01"):
        await audit.refuse_if_in_use(db)


async def test_nothing_is_created_after_a_refusal(monkeypatch, tmp_path):
    """The refusal comes before the first account or file."""
    async def refuse(_db):
        raise SystemExit("in use")

    monkeypatch.setattr(audit, "refuse_if_in_use", refuse)
    monkeypatch.setattr(audit, "KeycloakAdmin", lambda: pytest.fail("reached Keycloak"))
    target = tmp_path / "logins.csv"
    with pytest.raises(SystemExit, match="in use"):
        await audit.run(str(target))
    assert not target.exists()


def test_passwords_meet_the_realm_policy_and_differ():
    passwords = {audit.new_password() for _ in range(50)}
    assert len(passwords) == 50
    for password in passwords:
        assert len(password) >= 12
        assert all(re.search(kind, password) for kind in ("[A-Z]", "[a-z]", "[0-9]", "[^A-Za-z0-9]"))


def test_first_hospital_has_the_same_logins_and_roles_as_the_dev_setup():
    script = (Path(__file__).resolve().parents[2] / "scripts/dev_setup.sh").read_text()
    lines = re.findall(r"ensure_keycloak_user (dev\.\S+) .*?(\w+)\)$", script, re.MULTILINE)
    assert dict(lines) == audit.FIRST_LOGINS


def test_every_invented_patient_can_be_searched_by_uhid():
    numbers = [demo_uhid(i) for i in range(len(PEOPLE))]
    assert len(set(numbers)) == len(PEOPLE)
    for uhid in numbers:
        assert PatientSearchRequest(uhid=uhid).uhid == uhid
