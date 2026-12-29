"""A dose record can be corrected to "entered by mistake".

A dose recorded for the wrong patient, or twice, could only be corrected to
"held" or "refused". Both say something that did not happen. The new status is
for corrections only, and the record it corrects stays as it was.

Revision ID: 0126
Revises: 0125
Create Date: 2026-12-29
"""

from __future__ import annotations

from alembic import op

revision = "0126"
down_revision = "0125"
branch_labels = None
depends_on = None

TABLE = "medication_administration"
STATUS = "ck_medication_administration_status"
ONLY_CORRECTION = "error_is_correction"


def upgrade() -> None:
    op.drop_constraint(STATUS, TABLE, type_="check")
    op.create_check_constraint(STATUS, TABLE, "status IN ('given', 'held', 'refused', 'entered_in_error')")
    op.create_check_constraint(
        ONLY_CORRECTION, TABLE, "status <> 'entered_in_error' OR correction_of_id IS NOT NULL"
    )


def downgrade() -> None:
    # The old version knows no such status. The row stays, with its reason.
    op.execute(
        f"UPDATE {TABLE} SET status = 'held', reason = 'Entered by mistake: ' || reason "
        "WHERE status = 'entered_in_error'"
    )
    op.drop_constraint(ONLY_CORRECTION, TABLE, type_="check")
    op.drop_constraint(STATUS, TABLE, type_="check")
    op.create_check_constraint(STATUS, TABLE, "status IN ('given', 'held', 'refused')")
