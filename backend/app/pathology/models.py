from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID

from app.common.db import Base
from app.common.models import Blame, Timestamps, UUIDPk


class LabOrderItem(Base, UUIDPk, Timestamps, Blame):
    __tablename__ = "lab_order_items"

    order_id = Column(UUID(as_uuid=True), ForeignKey("orders.id", ondelete="RESTRICT"),
                       nullable=False, index=True)  # order.order_type = 'lab'
    accession_number = Column(String(30), unique=True, nullable=False)
    test_code = Column(String(30), nullable=True)
    test_name = Column(Text, nullable=False)
    sample_type = Column(String(50), nullable=False)  # enum-backed: §3 blanket rule

    # ADDED for #166 -- sample collection (barcode, timestamp) was previously
    # computed in the router but never persisted anywhere. See migration
    # 00XX_lab_barcode_collected_at.py.
    barcode = Column(String(50), unique=True, nullable=True)
    collected_at = Column(DateTime(timezone=True), nullable=True)

    department_id = Column(UUID(as_uuid=True), ForeignKey("departments.id", ondelete="RESTRICT"),
                            nullable=True, index=True)
    status = Column(
        String(50),
        nullable=False,
        server_default=text("'placed'")
    )
    estimated_minutes = Column(Integer, nullable=True)

    # Specimen lifecycle & rejection tracking (HD-22, migration 0077)
    specimen_status = Column(
        String(50),
        nullable=False,
        server_default=text("'pending_collection'")
    )
    # 0106: run here or sent out, copied from the diagnostic test list when the
    # item is placed. partner_lab names who has it when outsourced.
    processing = Column(String(50), nullable=False, server_default=text("'in_house'"))
    partner_lab = Column(String(160), nullable=True)

    rejection_reason = Column(String(50), nullable=True)
    recollected_from_id = Column(
        UUID(as_uuid=True),
        ForeignKey("lab_order_items.id", ondelete="RESTRICT"),
        nullable=True,
        index=True
    )


class LabResult(Base, UUIDPk, Timestamps):
    """
    Append-only, versioned. Corrections = new row (never UPDATE an existing result row).
    """
    __tablename__ = "lab_results"
    __table_args__ = (
        Index(
            "ix_lab_results_result_data",
            "result_data",
            postgresql_using="gin",
            postgresql_ops={"result_data": "jsonb_path_ops"},
        ),
    )

    lab_order_item_id = Column(UUID(as_uuid=True), ForeignKey("lab_order_items.id", ondelete="RESTRICT"),
                                nullable=False, index=True)
    version = Column(Integer, nullable=False)
    is_current = Column(Boolean, nullable=False)
    result_data = Column(JSONB, nullable=False)
    remarks = Column(Text, nullable=True)

    # ADDED for #218 -- required reason when a finalized result is amended.
    # NULL for original preliminary/final versions; required by the
    # amend_result endpoint for status='corrected' rows.
    amendment_reason = Column(Text, nullable=True)

    status = Column(String(50), nullable=False)

    # NOTE: not using the Blame mixin here on purpose. Blame declares BOTH
    # created_by and updated_by, but lab_results (migration 0010_lab.py) is
    # append-only/versioned -- rows are never updated in place, so there is
    # no updated_by column in the DB. Declaring it via Blame would create a
    # model attribute with no matching column. created_by alone gets the
    # real FK by hand instead, now that app.users exists on staging.
    created_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False)

    # UNIQUE(lab_order_item_id, version) + partial unique index WHERE is_current
    # Declared in Alembic migration (0010_lab.py), not here because
    # SQLAlchemy cannot define PostgreSQL partial unique indexes portably.


class LabResultCorrection(Base, UUIDPk, Timestamps):
    """A change to a released result, waiting for a second person (§3 0131).

    The proposed values stay here until a pathologist or lab supervisor approves
    them; only then does LabResult get its next version. Nothing that reads
    lab_results can show a correction that nobody has countersigned.
    """

    __tablename__ = "lab_result_corrections"
    __table_args__ = (
        CheckConstraint("status IN ('pending','approved','rejected')", name="status"),
        CheckConstraint(
            "(status = 'pending') = (decided_by IS NULL) AND (decided_by IS NULL) = (decided_at IS NULL) "
            "AND (status = 'approved') = (result_id IS NOT NULL)",
            name="decided",
        ),
        CheckConstraint("status <> 'approved' OR decided_by <> requested_by", name="second_person"),
        Index(
            "uq_lab_result_corrections_pending", "lab_order_item_id", unique=True,
            postgresql_where=text("status = 'pending'"), sqlite_where=text("status = 'pending'"),
        ),
    )

    lab_order_item_id = Column(UUID(as_uuid=True), ForeignKey("lab_order_items.id", ondelete="RESTRICT"),
                               nullable=False, index=True)
    base_result_id = Column(UUID(as_uuid=True), ForeignKey("lab_results.id", ondelete="RESTRICT"),
                            nullable=False, index=True)
    result_data = Column(JSONB, nullable=False)
    remarks = Column(Text, nullable=True)
    amendment_reason = Column(Text, nullable=False)
    status = Column(String(50), nullable=False, default="pending", server_default=text("'pending'"))
    requested_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"),
                          nullable=False, index=True)
    decided_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"),
                        nullable=True, index=True)
    decided_at = Column(DateTime(timezone=True), nullable=True)
    decision_note = Column(Text, nullable=True)
    result_id = Column(UUID(as_uuid=True), ForeignKey("lab_results.id", ondelete="RESTRICT"),
                       nullable=True, index=True)


class LabAnalyte(Base, UUIDPk):
    """Structured analyte and reference interval definition for lab tests (§3 0076)."""

    __tablename__ = "lab_analytes"
    __table_args__ = (
        Index("ix_lab_analytes_test_code_version", "test_code", "version"),
    )

    test_code = Column(String(50), nullable=False)
    analyte_code = Column(String(50), nullable=False)
    analyte_name = Column(String(100), nullable=False)
    value_type = Column(String(50), nullable=False, server_default=text("'numeric'"))
    unit = Column(String(30), nullable=True)
    reference_low = Column(Numeric(10, 3), nullable=True)
    reference_high = Column(Numeric(10, 3), nullable=True)
    critical_low = Column(Numeric(10, 3), nullable=True)
    critical_high = Column(Numeric(10, 3), nullable=True)
    sex = Column(String(50), nullable=True)
    age_min_days = Column(Integer, nullable=True)
    age_max_days = Column(Integer, nullable=True)
    display_order = Column(Integer, nullable=False, server_default=text("0"))
    is_required = Column(Boolean, nullable=False, server_default=text("true"))
    version = Column(Integer, nullable=False, server_default=text("1"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class LabSpecimenEvent(Base, UUIDPk):
    """Laboratory specimen collection, rejection and recollection audit trail (§3 0077)."""

    __tablename__ = "lab_specimen_events"

    lab_order_item_id = Column(
        UUID(as_uuid=True),
        ForeignKey("lab_order_items.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    event_type = Column(String(50), nullable=False)  # collected, received, rejected, recollected
    rejection_reason = Column(String(50), nullable=True)
    notes = Column(Text, nullable=True)
    performed_by = Column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="RESTRICT"),
        nullable=False,
    )
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), index=True)


class CriticalAlert(Base, UUIDPk):
    """Durable panic/critical laboratory alert and acknowledgement outbox (§3 0077)."""

    __tablename__ = "critical_alerts"

    facility_id = Column(
        UUID(as_uuid=True),
        ForeignKey("facilities.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    patient_id = Column(
        UUID(as_uuid=True),
        ForeignKey("patients.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    visit_id = Column(
        UUID(as_uuid=True),
        ForeignKey("visits.id", ondelete="RESTRICT"),
        nullable=True,
        index=True,
    )
    order_id = Column(
        UUID(as_uuid=True),
        ForeignKey("orders.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    test_code = Column(String(50), nullable=False)
    analyte_code = Column(String(50), nullable=False)
    analyte_name = Column(String(100), nullable=False)
    value = Column(Numeric(10, 3), nullable=False)
    unit = Column(String(30), nullable=True)
    critical_low = Column(Numeric(10, 3), nullable=True)
    critical_high = Column(Numeric(10, 3), nullable=True)
    severity = Column(String(50), nullable=False, server_default=text("'critical'"))
    status = Column(String(50), nullable=False, server_default=text("'unacknowledged'"), index=True)
    acknowledged_by = Column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="RESTRICT"),
        nullable=True,
        index=True,
    )
    acknowledged_at = Column(DateTime(timezone=True), nullable=True)
    acknowledgement_note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), index=True)

