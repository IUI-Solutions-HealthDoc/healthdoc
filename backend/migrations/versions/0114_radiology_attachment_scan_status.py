"""Record the malware scan of radiology attachments.

Revision ID: 0114
Revises: 0113
Create Date: 2026-12-24

`files` has had scan_status since 0019. Radiology attachments are stored apart
from it and had nowhere to say whether they were checked.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0114"
down_revision = "0113"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "radiology_attachments",
        sa.Column("scan_status", sa.String(50), nullable=False, server_default="skipped"),
    )
    op.create_check_constraint(
        op.f("ck_radiology_attachments_scan_status"),
        "radiology_attachments",
        "scan_status IN ('skipped', 'pending', 'clean', 'infected', 'failed')",
    )


def downgrade() -> None:
    op.drop_constraint(
        op.f("ck_radiology_attachments_scan_status"), "radiology_attachments", type_="check"
    )
    op.drop_column("radiology_attachments", "scan_status")
