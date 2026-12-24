"""Which staff roles one login may hold together.

Four roles exist to check the others: the auditor reads everything, the admin
creates logins and sets prices, the supervisor merges patient records, and the
HOD runs one department. A login that holds two of them checks itself.

`docs/architecture.html` separates them by design, but until this module any of
the twelve facility roles could be given to one person, all twelve included.

A pair that is not listed is allowed. The combinations small hospitals rely on
stay possible: HOD with a clinical role, reception or pharmacy with billing,
doctor or nurse with emergency, and lab with radiology.

The rules apply when a login is created. Logins that already exist keep their
roles: this app has no screen that changes them, and taking a role away from
someone on duty is a decision for the hospital.

`frontend/src/features/admin/role-policy.ts` holds the same table so that the
forms can explain a conflict before it is submitted. This one decides.
"""
from __future__ import annotations

from collections.abc import Iterable, Sequence

#: Roles that prescribe, dispense, test or treat.
CLINICAL_ROLES = ("doctor", "nurse", "pharmacist", "lab_tech", "radiology_tech", "emergency")

#: Read-only oversight. Compatible with nothing, so it is not in the table.
EXCLUSIVE_ROLE = "auditor"

#: Each pair is listed once, under the role with the wider authority.
CONFLICTS: dict[str, tuple[str, ...]] = {
    # An admin who also treats patients could prescribe, set the price and
    # approve the refund alone. To allow clinical admins, remove CLINICAL_ROLES
    # here and the same roles in the frontend table.
    "admin": ("supervisor", "hod", *CLINICAL_ROLES),
    "supervisor": ("hod",),
}


def role_conflict_message(roles: Iterable[str]) -> str | None:
    """Every conflict in one sentence each, or None when the roles fit together.

    All of them are named, not only the first, so that the person at the screen
    does not fix one and then be told about the next.
    """
    held = list(dict.fromkeys(roles))
    if EXCLUSIVE_ROLE in held and len(held) > 1:
        others = ", ".join(role for role in held if role != EXCLUSIVE_ROLE)
        sentences = [f"{EXCLUSIVE_ROLE} is read-only and cannot be combined with {others}."]
    else:
        sentences = []
    for role, blocked in CONFLICTS.items():
        clashes = [other for other in held if other in blocked]
        if role in held and clashes:
            sentences.append(f"{role} cannot be combined with {', '.join(clashes)}.")
    return " ".join(sentences) or None


def department_missing(roles: Sequence[str], department_id: object | None) -> bool:
    """An HOD is the head of one department, so the login has to say which.

    Without it the HOD screens refuse everything, which reads as a fault in the
    app and not as a missing field. Facility-wide roles (admin, supervisor,
    auditor) need no department.
    """
    return "hod" in roles and department_id is None


DEPARTMENT_REQUIRED = "A head of department (hod) needs a department."
