"""The hospital's diagnostic test list (migration 0106).

One row per test or study the hospital offers: pathology tests and imaging
studies (X-ray, ultrasound, CT, MRI, mammography). Each says whether the
hospital runs it itself or sends it to a partner lab or imaging centre, and
which one. A lab or radiology order item copies that answer when it is placed,
so a later change to the list does not rewrite where an old sample went.
"""

import uuid
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.common.db import Base
from app.common.models import Blame, Timestamps, UUIDPk

DIAGNOSTIC_CATEGORIES = ("pathology", "radiology")
#: Same values as app.common.enums.Modality; NULL for pathology.
RADIOLOGY_MODALITIES = ("xray", "ct", "mri", "usg", "mammo")
PROCESSING_SITES = ("in_house", "outsourced")


def _in(values: tuple[str, ...]) -> str:
    return ", ".join(f"'{value}'" for value in values)


class DiagnosticTest(Base, UUIDPk, Timestamps, Blame):
    __tablename__ = "diagnostic_tests"
    __audit_resource_type__ = "diagnostic_tests"
    __audit_facility_id_field__ = "facility_id"
    __table_args__ = (
        CheckConstraint(f"category IN ({_in(DIAGNOSTIC_CATEGORIES)})", name="ck_diagnostic_tests_category"),
        CheckConstraint(f"processing IN ({_in(PROCESSING_SITES)})", name="ck_diagnostic_tests_processing"),
        CheckConstraint(
            f"(category = 'radiology' AND modality IN ({_in(RADIOLOGY_MODALITIES)})) "
            "OR (category = 'pathology' AND modality IS NULL)",
            name="ck_diagnostic_tests_modality",
        ),
        # An outsourced test with no partner named cannot be chased.
        CheckConstraint(
            "processing <> 'outsourced' OR (partner_lab IS NOT NULL AND trim(partner_lab) <> '')",
            name="ck_diagnostic_tests_partner",
        ),
        CheckConstraint("trim(code) <> '' AND trim(name) <> ''", name="ck_diagnostic_tests_names"),
        CheckConstraint("price IS NULL OR price >= 0", name="ck_diagnostic_tests_price"),
        CheckConstraint(
            "turnaround_hours IS NULL OR turnaround_hours BETWEEN 1 AND 720", name="ck_diagnostic_tests_tat"
        ),
        UniqueConstraint("facility_id", "code", name="uq_diagnostic_tests_facility_code"),
        Index("ix_diagnostic_tests_facility_category", "facility_id", "category"),
        Index("ix_diagnostic_tests_created_by", "created_by"),
        Index("ix_diagnostic_tests_updated_by", "updated_by"),
    )

    facility_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("facilities.id", ondelete="RESTRICT"), nullable=False
    )
    #: Matches lab_order_items.test_code, and the analyte catalogue's test_code.
    code: Mapped[str] = mapped_column(String(30), nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    category: Mapped[str] = mapped_column(String(50), nullable=False)
    modality: Mapped[str | None] = mapped_column(String(50))
    #: Pathology only: blood, urine, stool... (the lab order item's sample_type).
    sample_type: Mapped[str | None] = mapped_column(String(50))
    processing: Mapped[str] = mapped_column(String(50), nullable=False, default="in_house", server_default="in_house")
    partner_lab: Mapped[str | None] = mapped_column(String(160))
    turnaround_hours: Mapped[int | None] = mapped_column(Integer)
    price: Mapped[Decimal | None] = mapped_column(Numeric(10, 2))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default="true")
