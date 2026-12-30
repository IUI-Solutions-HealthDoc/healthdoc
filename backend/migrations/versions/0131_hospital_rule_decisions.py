"""The hospital owner's decisions of 30 Dec 2026 that need a place to be stored.

- A prescribed medicine can be stopped, with who, when and why. The screens and
  the dose record already knew "stopped"; the status check refused it, so no
  row could ever have it.
- A change to a released lab result waits for a second person. The proposed
  values live in their own table, so nothing that reads lab_results can show
  them before they are approved.
- A bed may belong to another department than its ward. NULL is the ward's own.
- A hospital names its reception counters. Empty, the default, means that it
  does not use them. The visit keeps the counter it was opened at.

Revision ID: 0131
Revises: 0130
Create Date: 2026-12-30
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0131"
down_revision = "0130"
branch_labels = None
depends_on = None

_OLD_STATUSES = "'prescribed','dispensed','partially_dispensed','on_hold','cancelled'"


def upgrade() -> None:
    op.add_column("prescription_items", sa.Column("stopped_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("prescription_items", sa.Column("stopped_by", postgresql.UUID(as_uuid=True),
                                             sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=True))
    op.add_column("prescription_items", sa.Column("stop_reason", sa.Text(), nullable=True))
    op.drop_constraint("ck_prescription_items_status", "prescription_items", type_="check")
    op.create_check_constraint(
        "ck_prescription_items_status", "prescription_items", f"status IN ({_OLD_STATUSES},'stopped')")
    op.create_check_constraint(
        "stopped", "prescription_items",
        "(status = 'stopped') = (stopped_at IS NOT NULL) "
        "AND (stopped_at IS NULL) = (stopped_by IS NULL) "
        "AND (stopped_at IS NULL) = (stop_reason IS NULL)",
    )
    op.create_index("ix_prescription_items_stopped_by", "prescription_items", ["stopped_by"])

    op.create_table(
        "lab_result_corrections",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True,
                  server_default=sa.text("uuid_generate_v4()")),
        sa.Column("lab_order_item_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("lab_order_items.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("base_result_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("lab_results.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("result_data", postgresql.JSONB(), nullable=False),
        sa.Column("remarks", sa.Text(), nullable=True),
        sa.Column("amendment_reason", sa.Text(), nullable=False),
        sa.Column("status", sa.String(50), nullable=False, server_default="pending"),
        sa.Column("requested_by", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("decided_by", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=True),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("decision_note", sa.Text(), nullable=True),
        sa.Column("result_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("lab_results.id", ondelete="RESTRICT"), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("status IN ('pending','approved','rejected')", name="status"),
        sa.CheckConstraint(
            "(status = 'pending') = (decided_by IS NULL) AND (decided_by IS NULL) = (decided_at IS NULL) "
            "AND (status = 'approved') = (result_id IS NOT NULL)",
            name="decided",
        ),
        # The second signature is somebody else's.
        sa.CheckConstraint("status <> 'approved' OR decided_by <> requested_by",
                           name="second_person"),
    )
    op.create_index("ix_lab_result_corrections_lab_order_item_id", "lab_result_corrections", ["lab_order_item_id"])
    op.create_index("ix_lab_result_corrections_base_result_id", "lab_result_corrections", ["base_result_id"])
    op.create_index("ix_lab_result_corrections_requested_by", "lab_result_corrections", ["requested_by"])
    op.create_index("ix_lab_result_corrections_decided_by", "lab_result_corrections", ["decided_by"])
    op.create_index("ix_lab_result_corrections_result_id", "lab_result_corrections", ["result_id"])
    op.create_index(
        "uq_lab_result_corrections_pending", "lab_result_corrections", ["lab_order_item_id"],
        unique=True, postgresql_where=sa.text("status = 'pending'"),
    )

    op.add_column("beds", sa.Column("department_id", postgresql.UUID(as_uuid=True),
                                    sa.ForeignKey("departments.id", ondelete="RESTRICT"), nullable=True))
    op.create_index("ix_beds_department_id", "beds", ["department_id"])

    op.add_column("facilities", sa.Column(
        "reception_counters", postgresql.JSONB(), nullable=False, server_default=sa.text("'[]'")))
    op.add_column("visits", sa.Column("reception_counter", sa.String(50), nullable=True))


def downgrade() -> None:
    op.drop_column("visits", "reception_counter")
    op.drop_column("facilities", "reception_counters")
    op.drop_index("ix_beds_department_id", table_name="beds")
    op.drop_column("beds", "department_id")
    op.drop_table("lab_result_corrections")
    op.drop_index("ix_prescription_items_stopped_by", table_name="prescription_items")
    op.drop_constraint("stopped", "prescription_items", type_="check")
    op.drop_constraint("ck_prescription_items_status", "prescription_items", type_="check")
    # The older code has no word for a stopped medicine; cancelled keeps it from being given.
    op.execute("UPDATE prescription_items SET status = 'cancelled' WHERE status = 'stopped'")
    op.create_check_constraint(
        "ck_prescription_items_status", "prescription_items", f"status IN ({_OLD_STATUSES})")
    op.drop_column("prescription_items", "stop_reason")
    op.drop_column("prescription_items", "stopped_by")
    op.drop_column("prescription_items", "stopped_at")
