"""Diagnostic test list; lab and radiology items record in-house or outsourced.

Revision ID: 0106
Revises: 0105
Create Date: 2026-11-30

A hospital runs some tests itself and sends others to a partner lab or imaging
centre. Nothing recorded which, so a sample sent out looked identical to one in
the hospital's own analyser queue. diagnostic_tests is the hospital's list of
pathology tests and imaging studies, each in_house or outsourced with the
partner named. lab_order_items and radiology_order_items gain processing and
partner_lab, copied from the list when an item is placed; existing rows are
in_house, which is what every one of them was.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision = "0106"
down_revision = "0105"
branch_labels = None
depends_on = None

_PROCESSING = "processing IN ('in_house', 'outsourced')"


def upgrade() -> None:
    op.create_table(
        "diagnostic_tests",
        sa.Column("id", UUID(as_uuid=True), primary_key=True, server_default=sa.text("uuid_generate_v4()")),
        sa.Column("facility_id", UUID(as_uuid=True), sa.ForeignKey("facilities.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("code", sa.String(30), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("category", sa.String(50), nullable=False),
        sa.Column("modality", sa.String(50), nullable=True),
        sa.Column("sample_type", sa.String(50), nullable=True),
        sa.Column("processing", sa.String(50), nullable=False, server_default="in_house"),
        sa.Column("partner_lab", sa.String(160), nullable=True),
        sa.Column("turnaround_hours", sa.Integer(), nullable=True),
        sa.Column("price", sa.Numeric(10, 2), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("created_by", UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("updated_by", UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=True),
        sa.CheckConstraint("category IN ('pathology', 'radiology')", name="ck_diagnostic_tests_category"),
        sa.CheckConstraint(_PROCESSING, name="ck_diagnostic_tests_processing"),
        sa.CheckConstraint(
            "(category = 'radiology' AND modality IN ('xray', 'ct', 'mri', 'usg', 'mammo')) "
            "OR (category = 'pathology' AND modality IS NULL)",
            name="ck_diagnostic_tests_modality",
        ),
        sa.CheckConstraint(
            "processing <> 'outsourced' OR (partner_lab IS NOT NULL AND trim(partner_lab) <> '')",
            name="ck_diagnostic_tests_partner",
        ),
        sa.CheckConstraint("trim(code) <> '' AND trim(name) <> ''", name="ck_diagnostic_tests_names"),
        sa.CheckConstraint("price IS NULL OR price >= 0", name="ck_diagnostic_tests_price"),
        sa.CheckConstraint(
            "turnaround_hours IS NULL OR turnaround_hours BETWEEN 1 AND 720", name="ck_diagnostic_tests_tat"
        ),
        sa.UniqueConstraint("facility_id", "code", name="uq_diagnostic_tests_facility_code"),
    )
    op.create_index("ix_diagnostic_tests_facility_category", "diagnostic_tests", ["facility_id", "category"])
    op.create_index("ix_diagnostic_tests_created_by", "diagnostic_tests", ["created_by"])
    op.create_index("ix_diagnostic_tests_updated_by", "diagnostic_tests", ["updated_by"])

    # Spelled out per table, not looped: scripts/schema_drift_check.py reads
    # literal add_column calls.
    op.add_column("lab_order_items", sa.Column("processing", sa.String(50), nullable=False, server_default="in_house"))
    op.add_column("lab_order_items", sa.Column("partner_lab", sa.String(160), nullable=True))
    op.create_check_constraint("ck_lab_order_items_processing", "lab_order_items", _PROCESSING)
    op.add_column("radiology_order_items", sa.Column("processing", sa.String(50), nullable=False, server_default="in_house"))
    op.add_column("radiology_order_items", sa.Column("partner_lab", sa.String(160), nullable=True))
    op.create_check_constraint("ck_radiology_order_items_processing", "radiology_order_items", _PROCESSING)


def downgrade() -> None:
    for table in ("lab_order_items", "radiology_order_items"):
        op.drop_constraint(f"ck_{table}_processing", table, type_="check")
        op.drop_column(table, "partner_lab")
        op.drop_column(table, "processing")
    op.drop_index("ix_diagnostic_tests_updated_by", table_name="diagnostic_tests")
    op.drop_index("ix_diagnostic_tests_created_by", table_name="diagnostic_tests")
    op.drop_index("ix_diagnostic_tests_facility_category", table_name="diagnostic_tests")
    op.drop_table("diagnostic_tests")
