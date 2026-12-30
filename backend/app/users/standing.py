"""Rights that come with a person's title, on top of their role.

The hospital owner named two (30 Dec 2026): a consultant may stop another
doctor's medicine in their own department's ward, and a pathologist or lab
supervisor countersigns a change to a released lab result. HealthDoc has no
roles for these; it has the title that an admin writes on the login. Nobody can
change their own title, and an unknown title gives no right.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Iterable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.users.models import User

_CONSULTANT = re.compile(r"\bconsultant\b", re.IGNORECASE)
_LAB_APPROVER = re.compile(
    r"\bpatholog(?:ist|y\s+consultant)\b"
    r"|\blab(?:oratory)?\s+(?:supervisor|in[\s-]?charge|head)\b"
    r"|\bhead\s+of\s+(?:the\s+)?lab(?:oratory)?\b",
    re.IGNORECASE,
)


def is_consultant(roles: Iterable[str], designation: str | None) -> bool:
    return "doctor" in set(roles) and bool(_CONSULTANT.search(designation or ""))


def approves_lab_corrections(roles: Iterable[str], designation: str | None) -> bool:
    return bool({"lab_tech", "doctor"} & set(roles)) and bool(_LAB_APPROVER.search(designation or ""))


async def designation_of(db: AsyncSession, user_id: uuid.UUID) -> str | None:
    return await db.scalar(select(User.designation).where(User.id == user_id))
