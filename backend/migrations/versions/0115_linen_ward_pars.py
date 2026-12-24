"""How much linen each ward should have.

Revision ID: 0115
Revises: 0114
Create Date: 2026-12-24
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0115"
down_revision = "0114"
branch_labels = None
depends_on = None

_ITEM_TYPES = (
    "'bed_sheet', 'draw_sheet', 'pillow_cover', 'blanket', 'patient_gown', 'towel', 'curtain', 'ot_linen', 'other'"
)


def upgrade() -> None:
    op.create_table(
        "linen_ward_pars",
        sa.Column("id", postgresql.UUID(as_uuid=True), server_default=sa.text("uuid_generate_v4()"), primary_key=True),
        sa.Column("facility_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("facilities.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("ward_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("wards.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("item_type", sa.String(50), nullable=False),
        sa.Column("par_quantity", sa.Integer(), nullable=False),
        sa.Column("set_by", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("set_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(f"item_type IN ({_ITEM_TYPES})", name=op.f("ck_linen_ward_pars_item_type")),
        sa.CheckConstraint("par_quantity >= 0 AND par_quantity <= 5000", name=op.f("ck_linen_ward_pars_par_quantity")),
    )
    op.create_index("uq_linen_ward_pars_ward_type", "linen_ward_pars", ["ward_id", "item_type"], unique=True)
    op.create_index("ix_linen_ward_pars_facility_id", "linen_ward_pars", ["facility_id"])
    op.create_index("ix_linen_ward_pars_set_by", "linen_ward_pars", ["set_by"])


def downgrade() -> None:
    op.drop_table("linen_ward_pars")
