"""Identity input must be rejected before Keycloak or a facility database write."""

import re
import uuid
from itertools import combinations
from pathlib import Path
from typing import get_args

import pytest
from pydantic import ValidationError

from app.users.role_policy import CLINICAL_ROLES, CONFLICTS, role_conflict_message
from app.users.schemas import AccountRequestCreate, FacilityStaffRole, UserCreate

ALL_ROLES = get_args(FacilityStaffRole)


def test_usernames_cannot_contain_spaces() -> None:
    with pytest.raises(ValidationError):
        UserCreate(
            username="nurse one",
            full_name="Nurse One",
            roles=["nurse"],
            temporary_password="temporary-1",
        )


@pytest.mark.parametrize("role", ["patient", "superadmin"])
def test_facility_admin_cannot_mint_non_staff_roles(role: str) -> None:
    with pytest.raises(ValidationError):
        UserCreate(
            username="valid.user",
            full_name="Valid User",
            roles=[role],
            temporary_password="temporary-1",
        )


def _new_user(roles, department_id=None) -> UserCreate:
    return UserCreate(
        username="valid.user", full_name="Valid User", roles=roles,
        department_id=department_id, temporary_password="temporary-1",
    )


def _new_request(roles, department_id=None) -> AccountRequestCreate:
    return AccountRequestCreate(
        requested_for_full_name="Valid User", requested_username="valid.user",
        requested_roles=roles, department_id=department_id,
        justification="Cover for the medical ward from January.",
    )


#: Both ways of creating a login. A rule on one of them only is no rule.
both_ways = pytest.mark.parametrize("build", [_new_user, _new_request], ids=["new_user", "account_request"])


@both_ways
@pytest.mark.parametrize("roles", [
    ["hod", "doctor"],
    ["hod", "nurse"],
    ["receptionist", "billing"],
    ["pharmacist", "billing"],
    ["doctor", "emergency"],
    ["nurse", "emergency"],
    ["lab_tech", "radiology_tech"],
], ids="+".join)
def test_combinations_that_hospitals_rely_on_stay_possible(build, roles) -> None:
    created = build(roles, uuid.uuid4() if "hod" in roles else None)
    assert (created.roles if build is _new_user else created.requested_roles) == roles


@both_ways
@pytest.mark.parametrize("role", ALL_ROLES)
def test_every_role_can_be_held_alone(build, role) -> None:
    build([role], uuid.uuid4() if role == "hod" else None)


@both_ways
@pytest.mark.parametrize("role", [role for role in ALL_ROLES if role != "auditor"])
def test_an_auditor_holds_no_other_role(build, role) -> None:
    with pytest.raises(ValidationError, match=f"auditor is read-only and cannot be combined with {role}"):
        build([role, "auditor"], uuid.uuid4())


@both_ways
@pytest.mark.parametrize("pair", list(combinations(["admin", "supervisor", "hod"], 2)), ids="+".join)
def test_authority_roles_are_not_combined(build, pair) -> None:
    for roles in (list(pair), list(reversed(pair))):
        with pytest.raises(ValidationError, match=f"{pair[0]} cannot be combined with {pair[1]}"):
            build(roles, uuid.uuid4())


@both_ways
@pytest.mark.parametrize("role", CLINICAL_ROLES)
def test_an_admin_holds_no_clinical_role(build, role) -> None:
    with pytest.raises(ValidationError, match=f"admin cannot be combined with {role}"):
        build([role, "admin"])


@both_ways
def test_all_roles_at_once_are_refused_and_every_conflict_is_named(build) -> None:
    with pytest.raises(ValidationError) as refused:
        build(list(ALL_ROLES), uuid.uuid4())
    message = str(refused.value)
    assert "auditor is read-only" in message
    assert "admin cannot be combined with doctor, nurse, lab_tech, radiology_tech" in message
    assert "supervisor cannot be combined with hod" in message


@both_ways
def test_an_hod_needs_a_department(build) -> None:
    with pytest.raises(ValidationError, match="needs a department"):
        build(["hod"])
    for role in ("admin", "auditor", "supervisor"):
        build([role])  # Facility-wide, so there is no department to name.


def test_a_role_listed_twice_is_not_a_conflict_with_itself() -> None:
    assert role_conflict_message(["auditor", "auditor"]) is None


def test_the_screens_use_the_same_table() -> None:
    """The forms grey out what the server would refuse. If the two tables
    drift apart, a role is greyed out for no reason or refused without warning."""
    source = Path(__file__).parents[2] / "frontend/src/features/admin/role-policy.ts"
    if not source.exists():
        pytest.skip("the frontend is not mounted beside the backend here")
    block = re.search(r"ROLE_CONFLICTS[^=]*= \{(.*?)\n\};", source.read_text(), re.S)
    assert block, "ROLE_CONFLICTS was not found"
    table = {
        role: set(re.findall(r'"(\w+)"', listed))
        for role, listed in re.findall(r"(\w+): \[(.*?)\]", block[1], re.S)
    }
    assert table == {role: set(blocked) for role, blocked in CONFLICTS.items()}


def test_account_request_uses_the_same_identity_policy() -> None:
    with pytest.raises(ValidationError):
        AccountRequestCreate(
            requested_for_full_name="Platform Owner",
            requested_username="platform owner",
            requested_roles=["superadmin"],
            justification="Facility staffing must not create this role.",
        )
