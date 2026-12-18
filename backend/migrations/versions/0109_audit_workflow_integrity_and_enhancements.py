"""Workflow integrity fixes and hospital operational enhancements.

Revision ID: 0109
Revises: 0108
Create Date: 2026-12-18

Closes schema-level blockers found in the Dec 2026 end-to-end audit:
- Aligns PostgreSQL ck_orders_status with OrderStatus (adds 'accepted', fixing
  HTTP 500 when nurses accept pending doctor orders).
- Aligns PostgreSQL ck_blood_units_status with BloodUnitStatus (adds 'quarantined')
  and adds component separation + TTI screening metadata on blood_units.
- Adds ward age/sex eligibility metadata (ward_type, min_age_years, max_age_years,
  allowed_sex) so admissions can prevent paediatric/cross-sex misplacement.
- Adds department_id on ot_schedules (backfilled from visits) for HOD scoping.
- Deduplicates pending clinical_dispositions per visit & open routine/terminal/linen
  housekeeping tasks per ward/bed/type and guarantees uniqueness with partial indexes.
- Adds isolation/verification fields on housekeeping_tasks and vendor/challan fields
  on linen_batches.
- Adds issue_rate_mrp on grn_items so GRN verification populates batch MRP.
- Widens machine_maintenance_logs.machine_id to 120 chars and adds equipment_id FK;
  adds NABH PM/calibration/AMC fields on equipment.
- Adds sex, age_min_days, age_max_days, display_order on lab_analytes.
- Adds clinical_indication, contrast_used, radiation_dose, is_critical_finding on
  radiology_order_items and is_critical on radiology_reports.
- Adds facility_id on outbox_events and outbox_dead_letter for tenant isolation.
- Refines trg_audit_logs_block_update so audit_logs stays append-only while
  allowing the single one-way NULL -> non-NULL write of sealing columns
  (prev_hash, entry_hash, signature, signer_key_id, sealed_at).
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from app.common.enums import BloodComponentType, BloodUnitStatus, OrderStatus

revision = "0109"
down_revision = "0108"
branch_labels = None
depends_on = None

_NIL_UUID = "'00000000-0000-0000-0000-000000000000'::uuid"


def upgrade() -> None:
    # 1. orders.status CHECK: add 'accepted' (matches OrderStatus & 0045 checkoff)
    op.drop_constraint("ck_orders_status", "orders", type_="check")
    op.create_check_constraint(
        "ck_orders_status", "orders", OrderStatus.sql_check("status")
    )

    # 2. blood_units: add 'quarantined' status + component/TTI/discard fields
    op.drop_constraint("ck_blood_units_status", "blood_units", type_="check")
    op.create_check_constraint(
        "ck_blood_units_status", "blood_units", BloodUnitStatus.sql_check("status")
    )
    op.add_column(
        "blood_units",
        sa.Column(
            "component_type",
            sa.String(50),
            nullable=False,
            server_default=sa.text("'whole_blood'"),
        ),
    )
    op.add_column(
        "blood_units",
        sa.Column(
            "parent_unit_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("blood_units.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.add_column(
        "blood_units",
        sa.Column("screening_details", postgresql.JSONB, nullable=True),
    )
    op.add_column(
        "blood_units",
        sa.Column("discard_reason", sa.Text, nullable=True),
    )
    op.create_check_constraint(
        "ck_blood_units_component_type",
        "blood_units",
        BloodComponentType.sql_check("component_type"),
    )
    op.create_index("ix_blood_units_parent_unit_id", "blood_units", ["parent_unit_id"])

    # 3. wards: age/sex eligibility metadata
    op.add_column("wards", sa.Column("ward_type", sa.String(50), nullable=True))
    op.add_column("wards", sa.Column("min_age_years", sa.Integer, nullable=True))
    op.add_column("wards", sa.Column("max_age_years", sa.Integer, nullable=True))
    op.add_column("wards", sa.Column("allowed_sex", sa.String(50), nullable=True))
    op.create_check_constraint(
        "ck_wards_allowed_sex",
        "wards",
        "allowed_sex IS NULL OR allowed_sex IN ('male','female','any')",
    )
    op.create_check_constraint(
        "ck_wards_age_bounds",
        "wards",
        "min_age_years IS NULL OR max_age_years IS NULL OR min_age_years <= max_age_years",
    )
    # Backfill sensible ward eligibility metadata for standard ward types
    op.execute(
        """
        UPDATE wards
           SET ward_type = 'paediatric', min_age_years = 0, max_age_years = 14, allowed_sex = 'any'
         WHERE ward_type IS NULL
           AND (lower(name) LIKE '%paediatric%' OR lower(name) LIKE '%pediatric%' OR lower(name) LIKE '%picu%' OR lower(name) LIKE '%nicu%');
        UPDATE wards
           SET ward_type = 'maternity', min_age_years = 12, allowed_sex = 'female'
         WHERE ward_type IS NULL
           AND (lower(name) LIKE '%maternity%' OR lower(name) LIKE '%obstetric%' OR lower(name) LIKE '%labour%');
        UPDATE wards
           SET ward_type = 'general', min_age_years = 15, allowed_sex = 'female'
         WHERE ward_type IS NULL
           AND lower(name) LIKE '%female%';
        UPDATE wards
           SET ward_type = 'general', min_age_years = 15, allowed_sex = 'male'
         WHERE ward_type IS NULL
           AND lower(name) LIKE '%male%' AND lower(name) NOT LIKE '%female%';
        """
    )

    # 4. ot_schedules: department_id for HOD scoping (backfill from visits)
    op.add_column(
        "ot_schedules",
        sa.Column(
            "department_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("departments.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.create_index("ix_ot_schedules_department_id", "ot_schedules", ["department_id"])
    op.execute(
        """
        UPDATE ot_schedules os
           SET department_id = v.department_id
          FROM visits v
         WHERE os.visit_id = v.id
           AND os.department_id IS NULL
           AND v.department_id IS NOT NULL
        """
    )

    # 5. clinical_dispositions: clean duplicate pending orders per visit, add partial unique index
    op.execute(
        """
        UPDATE clinical_dispositions d
           SET status = 'cancelled', updated_at = now()
          FROM (
                SELECT id,
                       row_number() OVER (
                           PARTITION BY visit_id, disposition_type
                           ORDER BY created_at DESC, id DESC
                       ) AS rn
                  FROM clinical_dispositions
                 WHERE status = 'pending'
               ) ranked
         WHERE d.id = ranked.id AND ranked.rn > 1
        """
    )
    op.execute(
        """
        CREATE UNIQUE INDEX uq_clinical_dispositions_open_visit
            ON clinical_dispositions (visit_id, disposition_type)
         WHERE status = 'pending'
        """
    )

    # 6. housekeeping_tasks: dedupe open routine/terminal/linen tasks + infection-control fields
    op.execute(
        f"""
        UPDATE housekeeping_tasks h
           SET status = 'cancelled',
               completed_at = now(),
               cancel_reason = 'Duplicate open task cleaned up during migration',
               updated_at = now()
          FROM (
                SELECT id,
                       row_number() OVER (
                           PARTITION BY facility_id, ward_id, coalesce(bed_id, {_NIL_UUID}), task_type
                           ORDER BY requested_at ASC, id ASC
                       ) AS rn
                  FROM housekeeping_tasks
                 WHERE task_type IN ('routine_clean', 'terminal_clean', 'linen_change')
                   AND status IN ('pending', 'in_progress')
               ) ranked
         WHERE h.id = ranked.id AND ranked.rn > 1
        """
    )
    op.execute(
        f"""
        CREATE UNIQUE INDEX uq_housekeeping_tasks_open_dedupe
            ON housekeeping_tasks (facility_id, ward_id, coalesce(bed_id, {_NIL_UUID}), task_type)
         WHERE task_type IN ('routine_clean', 'terminal_clean', 'linen_change')
           AND status IN ('pending', 'in_progress')
        """
    )
    op.add_column(
        "housekeeping_tasks",
        sa.Column("isolation_protocol", sa.Boolean, nullable=False, server_default=sa.text("false")),
    )
    op.add_column(
        "housekeeping_tasks",
        sa.Column(
            "verified_by",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.add_column(
        "housekeeping_tasks",
        sa.Column("verified_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_housekeeping_tasks_verified_by", "housekeeping_tasks", ["verified_by"])

    # 7. linen_batches: outsourced vendor/challan tracking
    op.add_column("linen_batches", sa.Column("vendor_name", sa.String(120), nullable=True))
    op.add_column("linen_batches", sa.Column("challan_number", sa.String(80), nullable=True))

    # 8. grn_items: capture issue_rate_mrp for batch valuation & billing
    op.add_column("grn_items", sa.Column("issue_rate_mrp", sa.Numeric(12, 2), nullable=True))

    # 9. machine_maintenance_logs: widen machine_id (50 -> 120) & add equipment_id FK
    op.alter_column(
        "machine_maintenance_logs",
        "machine_id",
        existing_type=sa.String(50),
        type_=sa.String(120),
        existing_nullable=False,
    )
    op.add_column(
        "machine_maintenance_logs",
        sa.Column(
            "equipment_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("equipment.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.create_index(
        "ix_machine_maintenance_logs_equipment_id",
        "machine_maintenance_logs",
        ["equipment_id", "performed_at"],
    )

    # 10. equipment: NABH PM/calibration/AMC fields
    op.add_column("equipment", sa.Column("serial_number", sa.String(100), nullable=True))
    op.add_column("equipment", sa.Column("manufacturer", sa.String(120), nullable=True))
    op.add_column("equipment", sa.Column("vendor_name", sa.String(120), nullable=True))
    op.add_column("equipment", sa.Column("amc_expiry_date", sa.Date, nullable=True))
    op.add_column("equipment", sa.Column("pm_interval_days", sa.Integer, nullable=True))
    op.add_column("equipment", sa.Column("next_pm_due_at", sa.Date, nullable=True))
    op.add_column("equipment", sa.Column("next_calibration_due_at", sa.Date, nullable=True))

    # 11. lab_analytes: age/sex/paediatric ranges + display_order
    op.add_column("lab_analytes", sa.Column("sex", sa.String(50), nullable=True))
    op.add_column("lab_analytes", sa.Column("age_min_days", sa.Integer, nullable=True))
    op.add_column("lab_analytes", sa.Column("age_max_days", sa.Integer, nullable=True))
    op.add_column(
        "lab_analytes",
        sa.Column("display_order", sa.Integer, nullable=False, server_default=sa.text("0")),
    )

    # 12. radiology: clinical indication, contrast/radiation safety, critical finding flag
    op.add_column("radiology_order_items", sa.Column("clinical_indication", sa.Text, nullable=True))
    op.add_column("radiology_order_items", sa.Column("contrast_used", sa.Boolean, nullable=True))
    op.add_column("radiology_order_items", sa.Column("radiation_dose", sa.String(100), nullable=True))
    op.add_column(
        "radiology_order_items",
        sa.Column("is_critical_finding", sa.Boolean, nullable=False, server_default=sa.text("false")),
    )
    op.add_column(
        "radiology_reports",
        sa.Column("is_critical", sa.Boolean, nullable=False, server_default=sa.text("false")),
    )

    # 13. outbox_events & outbox_dead_letter: facility_id tenancy scoping
    op.add_column(
        "outbox_events",
        sa.Column(
            "facility_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("facilities.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.create_index("ix_outbox_events_facility_id", "outbox_events", ["facility_id"])
    op.add_column(
        "outbox_dead_letter",
        sa.Column(
            "facility_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("facilities.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.create_index("ix_outbox_dead_letter_facility_id", "outbox_dead_letter", ["facility_id"])

    # 14. audit_logs append-only trigger: allow one-way NULL -> non-NULL hash sealing only
    op.execute(
        """
        CREATE OR REPLACE FUNCTION trg_audit_logs_block_update() RETURNS trigger AS $$
        BEGIN
            IF TG_OP = 'UPDATE'
               AND OLD.entry_hash IS NULL
               AND OLD.sealed_at IS NULL
               AND NEW.entry_hash IS NOT NULL
               AND NEW.sealed_at IS NOT NULL
               AND NEW.id IS NOT DISTINCT FROM OLD.id
               AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
               AND NEW.facility_id IS NOT DISTINCT FROM OLD.facility_id
               AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id
               AND NEW.role IS NOT DISTINCT FROM OLD.role
               AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
               AND NEW.action IS NOT DISTINCT FROM OLD.action
               AND NEW.resource_type IS NOT DISTINCT FROM OLD.resource_type
               AND NEW.resource_id IS NOT DISTINCT FROM OLD.resource_id
               AND NEW.patient_id IS NOT DISTINCT FROM OLD.patient_id
               AND NEW.visit_id IS NOT DISTINCT FROM OLD.visit_id
               AND NEW.old_value IS NOT DISTINCT FROM OLD.old_value
               AND NEW.new_value IS NOT DISTINCT FROM OLD.new_value
               AND NEW.reason IS NOT DISTINCT FROM OLD.reason
               AND NEW.ip_address IS NOT DISTINCT FROM OLD.ip_address
               AND NEW.device_id IS NOT DISTINCT FROM OLD.device_id
               AND NEW.chain_seq IS NOT DISTINCT FROM OLD.chain_seq
            THEN
                RETURN NEW;
            END IF;
            RAISE EXCEPTION 'audit_logs is append-only: % not permitted on this table', TG_OP;
        END;
        $$ LANGUAGE plpgsql;
        """
    )


def downgrade() -> None:
    op.execute(
        """
        CREATE OR REPLACE FUNCTION trg_audit_logs_block_update() RETURNS trigger AS $$
        BEGIN
            RAISE EXCEPTION 'audit_logs is append-only: % not permitted on this table', TG_OP;
        END;
        $$ LANGUAGE plpgsql;
        """
    )

    op.drop_index("ix_outbox_dead_letter_facility_id", table_name="outbox_dead_letter")
    op.drop_column("outbox_dead_letter", "facility_id")
    op.drop_index("ix_outbox_events_facility_id", table_name="outbox_events")
    op.drop_column("outbox_events", "facility_id")

    op.drop_column("radiology_reports", "is_critical")
    op.drop_column("radiology_order_items", "is_critical_finding")
    op.drop_column("radiology_order_items", "radiation_dose")
    op.drop_column("radiology_order_items", "contrast_used")
    op.drop_column("radiology_order_items", "clinical_indication")

    op.drop_column("lab_analytes", "display_order")
    op.drop_column("lab_analytes", "age_max_days")
    op.drop_column("lab_analytes", "age_min_days")
    op.drop_column("lab_analytes", "sex")

    op.drop_column("equipment", "next_calibration_due_at")
    op.drop_column("equipment", "next_pm_due_at")
    op.drop_column("equipment", "pm_interval_days")
    op.drop_column("equipment", "amc_expiry_date")
    op.drop_column("equipment", "vendor_name")
    op.drop_column("equipment", "manufacturer")
    op.drop_column("equipment", "serial_number")

    op.drop_index("ix_machine_maintenance_logs_equipment_id", table_name="machine_maintenance_logs")
    op.drop_column("machine_maintenance_logs", "equipment_id")
    op.alter_column(
        "machine_maintenance_logs",
        "machine_id",
        existing_type=sa.String(120),
        type_=sa.String(50),
        existing_nullable=False,
    )

    op.drop_column("grn_items", "issue_rate_mrp")

    op.drop_column("linen_batches", "challan_number")
    op.drop_column("linen_batches", "vendor_name")

    op.drop_index("ix_housekeeping_tasks_verified_by", table_name="housekeeping_tasks")
    op.drop_column("housekeeping_tasks", "verified_at")
    op.drop_column("housekeeping_tasks", "verified_by")
    op.drop_column("housekeeping_tasks", "isolation_protocol")
    op.execute("DROP INDEX IF EXISTS uq_housekeeping_tasks_open_dedupe")

    op.execute("DROP INDEX IF EXISTS uq_clinical_dispositions_open_visit")

    op.drop_index("ix_ot_schedules_department_id", table_name="ot_schedules")
    op.drop_column("ot_schedules", "department_id")

    op.drop_constraint("ck_wards_age_bounds", "wards", type_="check")
    op.drop_constraint("ck_wards_allowed_sex", "wards", type_="check")
    op.drop_column("wards", "allowed_sex")
    op.drop_column("wards", "max_age_years")
    op.drop_column("wards", "min_age_years")
    op.drop_column("wards", "ward_type")

    op.drop_index("ix_blood_units_parent_unit_id", table_name="blood_units")
    op.drop_constraint("ck_blood_units_component_type", "blood_units", type_="check")
    op.drop_column("blood_units", "discard_reason")
    op.drop_column("blood_units", "screening_details")
    op.drop_column("blood_units", "parent_unit_id")
    op.drop_column("blood_units", "component_type")
    op.drop_constraint("ck_blood_units_status", "blood_units", type_="check")
    op.create_check_constraint(
        "ck_blood_units_status",
        "blood_units",
        "status IN ('available','reserved','issued','discarded','expired')",
    )

    op.drop_constraint("ck_orders_status", "orders", type_="check")
    op.create_check_constraint(
        "ck_orders_status",
        "orders",
        "status IN ('placed','in_progress','completed','cancelled')",
    )
