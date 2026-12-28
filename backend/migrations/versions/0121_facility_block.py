"""Record the block (tehsil) a facility is in.

The control room filters hospitals by district only. A district officer with
many hospitals works block by block, so the board needs it. It is optional and
starts empty: the superadmin fills it on the facility, and the board shows the
filter once any hospital in view has one.

Revision ID: 0121
Revises: 0120
Create Date: 2026-12-28
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0121"
down_revision = "0120"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("facilities", sa.Column("block", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("facilities", "block")
