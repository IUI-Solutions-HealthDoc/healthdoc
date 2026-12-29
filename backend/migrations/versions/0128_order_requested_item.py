"""An order keeps the name of what the doctor asked for.

An order for an outside lab has no lab or imaging row, and the name lived only
there. The doctor typed "CBC", and the referral said "lab": nobody could tell
which test to have done.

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


def downgrade() -> None:
    op.drop_column("orders", "requested_item")
