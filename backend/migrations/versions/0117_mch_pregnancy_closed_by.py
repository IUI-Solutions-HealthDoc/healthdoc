"""Say who closed a pregnancy, and when.

A pregnancy that ended kept its reason and nothing about who recorded it, so
the closed card could not answer the first question a colleague asks. Both
columns stay null on pregnancies closed before this: the audit trail has them,
and inventing them here would put a guess on a clinical record.

Revision ID: 0117
Revises: 0116
Create Date: 2026-12-28
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0117"
down_revision = "0116"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("mch_pregnancies", sa.Column("closed_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "mch_pregnancies",
        sa.Column("closed_by", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=True),
    )
    op.create_index("ix_mch_pregnancies_closed_by", "mch_pregnancies", ["closed_by"])


def downgrade() -> None:
    op.drop_index("ix_mch_pregnancies_closed_by", table_name="mch_pregnancies")
    op.drop_column("mch_pregnancies", "closed_by")
    op.drop_column("mch_pregnancies", "closed_at")
