"""An indent keeps the reason for a refusal, and can be taken back.

A refused indent said "approved by" and gave no reason: the reason went only
into the audit trail, where the pharmacist and the ward can't read it. A head
of department who raised an indent by mistake had no way to withdraw it, so it
waited for ever.

Revision ID: 0127
Revises: 0126
Create Date: 2026-12-29
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0127"
down_revision = "0126"
branch_labels = None
depends_on = None

STATUS = "ck_indents_status"


def upgrade() -> None:
    op.add_column("indents", sa.Column("decision_reason", sa.Text(), nullable=True))
    op.drop_constraint(STATUS, "indents", type_="check")
    op.create_check_constraint(
        STATUS, "indents", "status IN ('requested','approved','rejected','issued','cancelled')"
    )
    # Reasons given before this went only to the audit trail.
    op.execute(
        """
        UPDATE indents i SET decision_reason = a.reason
        FROM (
            SELECT DISTINCT ON (resource_id) resource_id, new_value->>'reason' AS reason
            FROM audit_logs
            WHERE resource_type = 'indents' AND action = 'reject' AND new_value->>'reason' IS NOT NULL
            ORDER BY resource_id, created_at DESC
        ) a
        WHERE a.resource_id = i.id AND i.status = 'rejected'
        """
    )


def downgrade() -> None:
    # The old version knows no such status. A withdrawn indent is a closed one.
    op.execute("UPDATE indents SET status = 'rejected' WHERE status = 'cancelled'")
    op.drop_constraint(STATUS, "indents", type_="check")
    op.create_check_constraint(STATUS, "indents", "status IN ('requested','approved','rejected','issued')")
    op.drop_column("indents", "decision_reason")
