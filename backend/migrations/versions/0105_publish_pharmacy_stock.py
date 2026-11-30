"""Facilities may publish their pharmacy stock on a public page.

Revision ID: 0105
Revises: 0104
Create Date: 2026-11-30

A QR code at the pharmacy counter opens /pharmacy-stock/<facility id>: what is
in stock now, by medicine, with no patient or staff data. Off unless the
owner turns it on, like publish_availability (0101).
"""

import sqlalchemy as sa
from alembic import op

revision = "0105"
down_revision = "0104"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "facilities",
        sa.Column("publish_pharmacy_stock", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )


def downgrade() -> None:
    op.drop_column("facilities", "publish_pharmacy_stock")
