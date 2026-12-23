"""Add ot_schedules.actual_started_at and unify Care Programme naming.

Revision ID: 0113
Revises: 0112
Create Date: 2026-12-23
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0113"
down_revision = "0112"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "ot_schedules",
        sa.Column("actual_started_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.execute(
        sa.text(
            """
            UPDATE care_programs
               SET program_name = REPLACE(program_name, 'Care Program', 'Care Programme')
             WHERE program_name LIKE '%Care Program%'
               AND program_name NOT LIKE '%Care Programme%'
            """
        )
    )
    op.execute(
        sa.text(
            """
            UPDATE program_enrolments
               SET program_name = REPLACE(program_name, 'Care Program', 'Care Programme')
             WHERE program_name LIKE '%Care Program%'
               AND program_name NOT LIKE '%Care Programme%'
            """
        )
    )


def downgrade() -> None:
    op.execute(
        sa.text(
            """
            UPDATE program_enrolments
               SET program_name = REPLACE(program_name, 'Care Programme', 'Care Program')
             WHERE program_name LIKE '%Care Programme%'
            """
        )
    )
    op.execute(
        sa.text(
            """
            UPDATE care_programs
               SET program_name = REPLACE(program_name, 'Care Programme', 'Care Program')
             WHERE program_name LIKE '%Care Programme%'
            """
        )
    )
    op.drop_column("ot_schedules", "actual_started_at")
