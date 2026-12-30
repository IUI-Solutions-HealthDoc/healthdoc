"""Changing a lab result that is already released.

The hospital owner's rule (30 Dec 2026): a second person, a pathologist or lab
supervisor, approves the change; the reason is mandatory; the original values
stay in the history as corrected. Until then every screen, report and shared
document keeps showing the released result.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import write_audit_log
from app.auth.deps import DbUser
from app.common.patient_brief import patient_briefs
from app.orders.models import Order
from app.pathology.models import LabOrderItem, LabResult, LabResultCorrection
from app.pathology.schemas import LabCorrectionOut
from app.users.models import User
from app.users.standing import approves_lab_corrections, designation_of

_RESOURCE = "lab_result_corrections"


async def may_approve(db: AsyncSession, user: DbUser) -> bool:
    return approves_lab_corrections(user.roles, await designation_of(db, user.id))


async def _approver_exists(db: AsyncSession, facility_id: uuid.UUID, *, besides: uuid.UUID) -> bool:
    """Whether the request can be approved at all, so that the lab hears it now.

    By title only: a role lives in Keycloak, and a title such as pathologist is
    given to nobody outside the lab.
    """
    titles = (
        await db.scalars(
            select(User.designation).where(
                User.facility_id == facility_id, User.is_active.is_(True),
                User.id != besides, User.designation.is_not(None))
        )
    ).all()
    return any(approves_lab_corrections(["lab_tech"], title) for title in titles)


async def pending_for(db: AsyncSession, item_id: uuid.UUID, *, lock: bool = False) -> LabResultCorrection | None:
    query = select(LabResultCorrection).where(
        LabResultCorrection.lab_order_item_id == item_id, LabResultCorrection.status == "pending")
    return (await db.execute(query.with_for_update() if lock else query)).scalar_one_or_none()


async def request_correction(
    db: AsyncSession, *, item: LabOrderItem, current: LabResult, result_data: dict,
    remarks: str | None, reason: str, user: DbUser,
) -> LabResultCorrection:
    if await pending_for(db, item.id) is not None:
        raise HTTPException(409, {
            "code": "correction_pending",
            "message": "A correction of this result is already waiting for approval.",
        })
    row = LabResultCorrection(
        id=uuid.uuid4(), lab_order_item_id=item.id, base_result_id=current.id, result_data=result_data,
        remarks=remarks, amendment_reason=reason, status="pending", requested_by=user.id,
    )
    db.add(row)
    await db.flush()
    await write_audit_log(
        db, facility_id=user.facility_id, action="create", resource_type=_RESOURCE,
        resource_id=row.id, user_id=user.id, reason=reason,
        new_value={"lab_order_item_id": str(item.id), "result_id": str(current.id), "status": "pending"},
    )
    await db.refresh(row)
    return row


async def scoped_correction(db: AsyncSession, correction_id: uuid.UUID, facility_id: uuid.UUID) -> uuid.UUID:
    """The test it belongs to; 404 for another hospital's, as for one that isn't there."""
    item_id = await db.scalar(
        select(LabResultCorrection.lab_order_item_id)
        .join(LabOrderItem, LabOrderItem.id == LabResultCorrection.lab_order_item_id)
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(LabResultCorrection.id == correction_id, Order.facility_id == facility_id)
    )
    if item_id is None:
        raise HTTPException(404, "Correction not found")
    return item_id


async def _open_correction(db: AsyncSession, correction_id: uuid.UUID) -> LabResultCorrection:
    """The caller holds the test's row lock, so two people can't both decide."""
    row = (
        await db.execute(
            select(LabResultCorrection).where(LabResultCorrection.id == correction_id)
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalar_one()
    if row.status != "pending":
        raise HTTPException(409, {
            "code": "correction_decided", "message": "This correction has already been decided.",
        })
    return row


async def approve(db: AsyncSession, *, correction_id: uuid.UUID, user: DbUser) -> LabResult:
    row = await _open_correction(db, correction_id)
    if row.requested_by == user.id:
        raise HTTPException(403, {
            "code": "second_person_required",
            "message": "Another person has to approve this correction. You entered it yourself.",
        })
    if not await may_approve(db, user):
        raise HTTPException(403, {
            "code": "not_an_approver",
            "message": "Only a pathologist or lab supervisor can approve a corrected result.",
        })
    base = await db.get(LabResult, row.base_result_id, with_for_update=True)
    if base is None or not base.is_current:
        raise HTTPException(409, {
            "code": "result_changed",
            "message": "The released result has changed since this correction was entered.",
        })
    base.is_current = False
    await db.flush()
    result = LabResult(
        id=uuid.uuid4(), lab_order_item_id=row.lab_order_item_id, version=base.version + 1, is_current=True,
        result_data=row.result_data, remarks=row.remarks, status="corrected",
        amendment_reason=row.amendment_reason, created_by=row.requested_by,
    )
    db.add(result)
    await db.flush()
    row.status, row.decided_by, row.decided_at, row.result_id = "approved", user.id, datetime.now(UTC), result.id
    await db.flush()
    await write_audit_log(
        db, facility_id=user.facility_id, action="approve", resource_type=_RESOURCE,
        resource_id=row.id, user_id=user.id, reason=row.amendment_reason,
        old_value={"status": "pending", "result_id": str(base.id), "version": base.version},
        new_value={"status": "approved", "result_id": str(result.id), "version": result.version},
    )
    return result


async def reject(db: AsyncSession, *, correction_id: uuid.UUID, user: DbUser, note: str) -> LabResultCorrection:
    """Refused by an approver, or taken back by the person who entered it."""
    row = await _open_correction(db, correction_id)
    if row.requested_by != user.id and not await may_approve(db, user):
        raise HTTPException(403, {
            "code": "not_an_approver",
            "message": "Only a pathologist or lab supervisor can refuse a correction.",
        })
    row.status, row.decided_by, row.decided_at, row.decision_note = "rejected", user.id, datetime.now(UTC), note
    await db.flush()
    await write_audit_log(
        db, facility_id=user.facility_id, action="update", resource_type=_RESOURCE,
        resource_id=row.id, user_id=user.id, reason=note,
        old_value={"status": "pending"}, new_value={"status": "rejected"},
    )
    await db.refresh(row)
    return row


async def list_corrections(db: AsyncSession, *, user: DbUser, status: str | None) -> list[LabCorrectionOut]:
    query = (
        select(LabResultCorrection)
        .join(LabOrderItem, LabOrderItem.id == LabResultCorrection.lab_order_item_id)
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(Order.facility_id == user.facility_id)
        .order_by(LabResultCorrection.created_at.desc())
        .limit(100)
    )
    if status is not None:
        query = query.where(LabResultCorrection.status == status)
    return await describe(db, (await db.scalars(query)).all(), user=user)


async def describe(
    db: AsyncSession, rows: Iterable[LabResultCorrection], *, user: DbUser
) -> list[LabCorrectionOut]:
    rows = list(rows)
    if not rows:
        return []
    approver = await may_approve(db, user)
    in_lab = approver or "lab_tech" in user.roles
    names = dict((await db.execute(
        select(User.id, User.full_name).where(
            User.id.in_({r.requested_by for r in rows} | {r.decided_by for r in rows if r.decided_by}))
    )).all())
    items = {
        item.id: (item, patient_id) for item, patient_id in (await db.execute(
            select(LabOrderItem, Order.patient_id).join(Order, Order.id == LabOrderItem.order_id)
            .where(LabOrderItem.id.in_({r.lab_order_item_id for r in rows}))
        )).all()
    }
    released = {
        result.id: result.result_data
        for result in (await db.scalars(
            select(LabResult).where(LabResult.id.in_({r.base_result_id for r in rows})))).all()
    }
    briefs = await patient_briefs(db, [patient_id for _, patient_id in items.values()], user.facility_id)
    out = []
    for row in rows:
        item, patient_id = items[row.lab_order_item_id]
        brief = briefs.get(patient_id)
        pending = row.status == "pending"
        out.append(LabCorrectionOut(
            id=row.id, lab_order_item_id=item.id, accession_number=item.accession_number,
            test_name=item.test_name, test_code=item.test_code,
            patient_name=brief.patient_name if brief else None,
            patient_uhid=brief.patient_uhid if brief else None,
            status=row.status, amendment_reason=row.amendment_reason,
            requested_at=row.created_at, requested_by_name=names.get(row.requested_by),
            decided_at=row.decided_at, decided_by_name=names.get(row.decided_by), decision_note=row.decision_note,
            # On the ward the released value stands until the change is approved.
            # Only the lab sees what is proposed.
            released_data=released.get(row.base_result_id) if in_lab else None,
            proposed_data=row.result_data if in_lab else None,
            remarks=row.remarks if in_lab else None,
            can_approve=pending and approver and row.requested_by != user.id,
            can_reject=pending and (approver or row.requested_by == user.id),
            approver_exists=(
                await _approver_exists(db, user.facility_id, besides=row.requested_by) if pending else True),
        ))
    return out


async def history_names(
    db: AsyncSession, results: Iterable[LabResult]
) -> tuple[dict[uuid.UUID, str], dict[uuid.UUID, str]]:
    """Who entered each version, and who approved each corrected one."""
    results = list(results)
    entered = dict((await db.execute(
        select(User.id, User.full_name).where(User.id.in_({r.created_by for r in results}))
    )).all())
    approved = dict((await db.execute(
        select(LabResultCorrection.result_id, User.full_name)
        .join(User, User.id == LabResultCorrection.decided_by)
        .where(LabResultCorrection.result_id.in_({r.id for r in results}))
    )).all())
    return entered, approved
