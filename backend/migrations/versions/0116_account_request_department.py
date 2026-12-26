"""Record the department an account request is for.

An HOD login works only with a department, and a login made through an
account request had no way to carry one: the request table never asked. The
new HOD could sign in and every department screen refused them.

Nullable, because most staff roles have no department and requests that were
already filed did not name one.

Revision ID: 0116
Revises: 0115
Create Date: 2026-12-24
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0116"
down_revision = "0115"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "user_account_requests",
        sa.Column("department_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("departments.id", ondelete="RESTRICT"), nullable=True),
    )
    op.create_index("ix_user_account_requests_department_id", "user_account_requests", ["department_id"])


def downgrade() -> None:
    op.drop_index("ix_user_account_requests_department_id", table_name="user_account_requests")
    op.drop_column("user_account_requests", "department_id")
