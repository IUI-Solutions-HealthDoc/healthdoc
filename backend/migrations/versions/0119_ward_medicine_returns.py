"""A returned medicine can come from a ward, not only from a patient.

The returns screen always said "patient or ward", but `patient_id` was
mandatory, so ward stock that came back to the pharmacy had nowhere to go.
Exactly one of the two is now recorded.

The screen also offers "Damaged" and "Expired", which the check from 0077 never
allowed: choosing either ended in a server error. It allows them now.

Revision ID: 0119
Revises: 0118
Create Date: 2026-12-28
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0119"
down_revision = "0118"
branch_labels = None
depends_on = None

# The name 0077 gave it: the naming convention put the prefix on twice.
_DISPOSITION = "ck_pharmacy_returns_ck_pharmacy_returns_disposition"


def upgrade() -> None:
    op.add_column(
        "pharmacy_returns",
        sa.Column("ward_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("wards.id", ondelete="RESTRICT"), nullable=True),
    )
    op.create_index("ix_pharmacy_returns_ward_id", "pharmacy_returns", ["ward_id"])
    op.alter_column("pharmacy_returns", "patient_id", nullable=True)
    op.create_check_constraint(
        op.f("ck_pharmacy_returns_patient_or_ward"), "pharmacy_returns", "(patient_id IS NULL) <> (ward_id IS NULL)"
    )
    op.drop_constraint(op.f(_DISPOSITION), "pharmacy_returns")
    op.create_check_constraint(
        op.f(_DISPOSITION), "pharmacy_returns", "disposition IN ('resalable', 'quarantine', 'damaged', 'expired')"
    )


def downgrade() -> None:
    # Refused by the database while a ward, damaged or expired return exists:
    # the older schema has no place for it, and deleting it would lose a stock
    # movement.
    op.drop_constraint(op.f(_DISPOSITION), "pharmacy_returns")
    op.create_check_constraint(op.f(_DISPOSITION), "pharmacy_returns", "disposition IN ('quarantine', 'resalable')")
    op.alter_column("pharmacy_returns", "patient_id", nullable=False)
    op.drop_constraint(op.f("ck_pharmacy_returns_patient_or_ward"), "pharmacy_returns")
    op.drop_index("ix_pharmacy_returns_ward_id", table_name="pharmacy_returns")
    op.drop_column("pharmacy_returns", "ward_id")
