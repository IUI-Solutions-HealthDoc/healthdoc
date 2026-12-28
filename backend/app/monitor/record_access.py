"""The reason an officer gives before a hospital's patient records open.

Patient records name people, so the control room treats opening them as
break-glass: a written reason, one hour, and an entry in the hospital's audit
log that its administrator and auditor can read. The hour is per hospital: a
reason given for one opens nothing at another.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.monitor.models import MonitorRecordAccess

ACCESS_WINDOW = timedelta(hours=1)
REASON_MIN = 20
REASON_MAX = 500


async def active(
    db: AsyncSession, *, sub: str, facility_id: uuid.UUID, now: datetime
) -> MonitorRecordAccess | None:
    return (
        await db.execute(
            select(MonitorRecordAccess)
            .where(
                MonitorRecordAccess.keycloak_sub == sub,
                MonitorRecordAccess.facility_id == facility_id,
                MonitorRecordAccess.expires_at > now,
            )
            .order_by(MonitorRecordAccess.expires_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()


async def open_access(
    db: AsyncSession, *, sub: str, username: str, facility_id: uuid.UUID, reason: str, now: datetime
) -> MonitorRecordAccess:
    """Open the records for an hour, or return the access that is already open.

    A second press while access is open must not stretch the hour: the record
    says how long the officer could look, and that has to stay true.
    """
    found = await active(db, sub=sub, facility_id=facility_id, now=now)
    if found is not None:
        return found
    access = MonitorRecordAccess(
        id=uuid.uuid4(), facility_id=facility_id, keycloak_sub=sub, username=username,
        reason=reason, granted_at=now, expires_at=now + ACCESS_WINDOW,
    )
    db.add(access)
    await db.flush()
    await write_audit_log(
        db, facility_id=facility_id, action=AuditAction.BREAK_GLASS_ACCESS,
        resource_type="monitor_patient_records", resource_id=access.id, role="monitor", reason=reason,
        new_value={"monitor_sub": sub, "monitor_username": username, "expires_at": access.expires_at.isoformat()},
    )
    return access
