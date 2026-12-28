"""Ask a control-room officer for a reason before patient records open.

An officer could read any patient's visit by name with one click; the only
trace was the audit entry. Opening a hospital's patient records now needs a
written reason and lasts one hour. An officer has no users row, so
break_glass_grants (which points at users and at one patient) cannot hold it.

Revision ID: 0122
Revises: 0121
Create Date: 2026-12-28
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0122"
down_revision = "0121"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "monitor_record_access",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True,
                  server_default=sa.text("uuid_generate_v4()")),
        sa.Column("facility_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("facilities.id", name="fk_monitor_record_access_facility_id", ondelete="RESTRICT"),
                  nullable=False),
        sa.Column("keycloak_sub", sa.String(64), nullable=False),
        sa.Column("username", sa.String(100), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("granted_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("char_length(trim(reason)) >= 20", name="ck_monitor_record_access_reason"),
        sa.CheckConstraint("expires_at > granted_at", name="ck_monitor_record_access_window"),
    )
    op.create_index(
        "ix_monitor_record_access_sub_facility", "monitor_record_access",
        ["keycloak_sub", "facility_id", "expires_at"],
    )
    op.create_index("ix_monitor_record_access_facility_id", "monitor_record_access", ["facility_id"])


def downgrade() -> None:
    op.drop_table("monitor_record_access")
