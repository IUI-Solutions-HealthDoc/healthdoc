"""Equipment belongs to a department, so an HOD sees only their own machines.

Revision ID: 0107
Revises: 0106
Create Date: 2026-12-15

QA (Dec 2026) found an HOD's equipment screen listed every machine in the
hospital. The owner decided on 15 Dec 2026 that HODs see only their own
department's wards and equipment. Wards already carry department_id; equipment
had only a free-text location. Existing machines start with no department and
are visible to admins, nurses and supervisors until an admin assigns one;
nothing is guessed from the location text.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision = "0107"
down_revision = "0106"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "equipment",
        sa.Column(
            "department_id",
            UUID(as_uuid=True),
            sa.ForeignKey("departments.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.create_index("ix_equipment_department_id", "equipment", ["department_id"])


def downgrade() -> None:
    op.drop_index("ix_equipment_department_id", table_name="equipment")
    op.drop_column("equipment", "department_id")
