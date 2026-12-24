"""Lists that every hospital on the installation reads from one table.

The medicine master and the lab reference ranges have no facility column. An
edit at one hospital therefore changes allergy checks, controlled-drug rules or
critical-result alerts at every other one, where nobody sees it happen.
"""
from __future__ import annotations

import uuid

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.users.models import Facility


async def require_sole_facility(db: AsyncSession, facility_id: uuid.UUID) -> None:
    """Refuse the edit when another active hospital reads the same list."""
    other = await db.scalar(
        select(Facility.id).where(Facility.is_active.is_(True), Facility.id != facility_id).limit(1)
    )
    if other is not None:
        raise HTTPException(status_code=409, detail={
            "code": "shared_catalogue_entry",
            "message": "This entry is shared with other hospitals and cannot be changed by one of them.",
        })
