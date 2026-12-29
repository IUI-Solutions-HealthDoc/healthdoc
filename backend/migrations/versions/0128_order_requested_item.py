"""An order keeps the name of what the doctor asked for.

An order for an outside lab has no lab or imaging row, and the name lived only
there. The doctor typed "CBC", and the referral said "lab": nobody could tell
which test to have done.

A sample that was replaced by a new one is closed. It stayed "in progress" on
the lab's list, and its order could never be completed. An order whose every
scan was cancelled is closed too: the ward still saw it as open.

Revision ID: 0128
Revises: 0127
Create Date: 2026-12-30
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0128"
down_revision = "0127"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("orders", sa.Column("requested_item", sa.Text(), nullable=True))
    op.execute(
        "UPDATE lab_order_items SET status = 'cancelled' "
        "WHERE specimen_status = 'recollected' AND status IN ('placed', 'accepted', 'in_progress')"
    )
    op.execute(
        "UPDATE orders o SET status = 'cancelled' "
        "WHERE o.order_type = 'radiology' AND o.status IN ('placed', 'accepted', 'in_progress') "
        "AND EXISTS (SELECT 1 FROM radiology_order_items i WHERE i.order_id = o.id) "
        "AND NOT EXISTS (SELECT 1 FROM radiology_order_items i "
        "WHERE i.order_id = o.id AND i.status <> 'cancelled')"
    )


def downgrade() -> None:
    op.drop_column("orders", "requested_item")
