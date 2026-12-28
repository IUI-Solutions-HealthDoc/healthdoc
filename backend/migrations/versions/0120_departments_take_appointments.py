"""Say which departments a consultation can be booked in.

Reception and the patient portal offered every active department, so a patient
could be given an appointment with the Pharmacy. A department is bookable
unless an administrator says otherwise; pharmacies are turned off here because
no doctor consults there. Other departments keep what they have today.

Revision ID: 0120
Revises: 0119
Create Date: 2026-12-28
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0120"
down_revision = "0119"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "departments",
        sa.Column("takes_appointments", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.execute(
        "UPDATE departments SET takes_appointments = false "
        "WHERE name ILIKE '%pharmacy%' OR name ILIKE '%dispensary%' OR code ILIKE 'PHAR%'"
    )


def downgrade() -> None:
    op.drop_column("departments", "takes_appointments")
