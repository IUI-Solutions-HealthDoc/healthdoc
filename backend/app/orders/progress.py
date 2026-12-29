"""Closing a lab or radiology order when its department has finished it.

Only the item moved to 'released'. The order itself stayed 'placed' or
'accepted' for good, so the ward's list of pending orders and the inpatient
chart kept showing a verified blood count, or a cancelled scan, as still to do.
"""
from __future__ import annotations

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.orders.models import Order
from app.pathology.models import LabOrderItem
from app.radiology.models import RadiologyOrderItem

FINISHED = {"released", "cancelled"}


async def close_order_if_fulfilled(db: AsyncSession, order_id: UUID, *, actor_id: UUID) -> None:
    """Close the order once every item is released or cancelled.

    The caller has written its item. The order row is locked first, so of two
    items released at the same moment the second sees the first."""
    order = (
        await db.execute(select(Order).where(Order.id == order_id).with_for_update())
    ).scalar_one_or_none()
    if order is None or order.completed_at is not None or order.status == "cancelled":
        return
    statuses: list[str] = []
    for item in (LabOrderItem, RadiologyOrderItem):
        statuses += (await db.execute(select(item.status).where(item.order_id == order_id))).scalars()
    if not statuses or not set(statuses) <= FINISHED:
        return
    if "released" not in statuses:
        # Everything in it was cancelled: nobody has to do anything any more.
        order.status = "cancelled"
        order.updated_by = actor_id
        await db.flush()
        return

    from app.nursing.service import complete_order

    await complete_order(db, order_id, completed_by=actor_id, allow_diagnostic=True)
