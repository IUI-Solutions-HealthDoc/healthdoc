"""Say who marked a pregnancy as high risk, and when.

The card showed the reason and nothing about who gave it (QA question, 28 Dec
2026). Both columns stay null on pregnancies marked before this: the audit
trail has them.

Revision ID: 0130
Revises: 0129
Create Date: 2026-12-30
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0130"
down_revision = "0129"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("mch_pregnancies", sa.Column("high_risk_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "mch_pregnancies",
        sa.Column("high_risk_by", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=True),
    )
    op.create_index("ix_mch_pregnancies_high_risk_by", "mch_pregnancies", ["high_risk_by"])


def downgrade() -> None:
    op.drop_index("ix_mch_pregnancies_high_risk_by", table_name="mch_pregnancies")
    op.drop_column("mch_pregnancies", "high_risk_by")
    op.drop_column("mch_pregnancies", "high_risk_at")
