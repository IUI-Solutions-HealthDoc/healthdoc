"""Keep who corrected a meal record, when and from what.

A correction overwrote the outcome and the name of whoever recorded the meal;
only the audit log still said that lunch was first "served". The diet history
now shows it, so the record carries it: the outcome first recorded, who changed
it, when and why. Earlier corrections are filled in from the audit log, and
their meals get back the name of the person who recorded them.

Revision ID: 0124
Revises: 0123
Create Date: 2026-12-28
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0124"
down_revision = "0123"
branch_labels = None
depends_on = None

# A correction writes its own audit row with the reason; the automatic row for
# the same change has none.
CORRECTIONS = """
WITH corrections AS (
    SELECT a.resource_id, a.user_id, a.created_at, a.reason, a.old_value,
           row_number() OVER (PARTITION BY a.resource_id ORDER BY a.chain_seq) AS nth,
           row_number() OVER (PARTITION BY a.resource_id ORDER BY a.chain_seq DESC) AS from_last
    FROM audit_logs a
    WHERE a.resource_type = 'meal_services' AND a.action = 'update'
      AND a.reason IS NOT NULL AND a.user_id IS NOT NULL
)
UPDATE meal_services m
SET corrected_from = first.old_value ->> 'status',
    corrected_at = last.created_at,
    corrected_by = last.user_id,
    correction_reason = last.reason
FROM corrections first JOIN corrections last ON last.resource_id = first.resource_id AND last.from_last = 1
WHERE first.nth = 1 AND m.id = first.resource_id
  AND first.old_value ->> 'status' IN ('served', 'refused', 'not_served')
"""

FIRST_RECORDER = """
UPDATE meal_services m SET recorded_by = s.user_id
FROM (
    SELECT DISTINCT ON (a.resource_id) a.resource_id, a.user_id
    FROM audit_logs a
    WHERE a.resource_type = 'meal_services' AND a.action = 'create' AND a.user_id IS NOT NULL
    ORDER BY a.resource_id, a.chain_seq
) s
WHERE m.id = s.resource_id AND m.corrected_at IS NOT NULL
"""


def upgrade() -> None:
    op.add_column("meal_services", sa.Column("corrected_from", sa.String(50), nullable=True))
    op.add_column("meal_services", sa.Column("corrected_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("meal_services", sa.Column("corrected_by", postgresql.UUID(as_uuid=True), nullable=True))
    op.add_column("meal_services", sa.Column("correction_reason", sa.Text(), nullable=True))
    op.create_foreign_key(
        "fk_meal_services_corrected_by", "meal_services", "users", ["corrected_by"], ["id"], ondelete="RESTRICT",
    )
    op.create_index("ix_meal_services_corrected_by", "meal_services", ["corrected_by"])
    op.execute(CORRECTIONS)
    op.execute(FIRST_RECORDER)
    op.create_check_constraint(
        op.f("ck_meal_services_correction"), "meal_services",
        "(corrected_at IS NULL AND corrected_by IS NULL AND corrected_from IS NULL AND correction_reason IS NULL)"
        " OR (corrected_at IS NOT NULL AND corrected_by IS NOT NULL AND correction_reason IS NOT NULL"
        " AND corrected_from IN ('served', 'refused', 'not_served'))",
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_meal_services_correction"), "meal_services", type_="check")
    op.drop_index("ix_meal_services_corrected_by", table_name="meal_services")
    op.drop_constraint("fk_meal_services_corrected_by", "meal_services", type_="foreignkey")
    for column in ("correction_reason", "corrected_by", "corrected_at", "corrected_from"):
        op.drop_column("meal_services", column)
