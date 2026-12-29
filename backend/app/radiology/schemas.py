"""
Request/response shapes for the radiology API (#203).
Mirrors pathology/schemas.py pattern - snake_case, id + accession_number both returned.
"""
import uuid
from datetime import datetime
from typing import Annotated

from pydantic import AfterValidator, AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, field_validator

from app.common.given_reason import given_reason

MachineId = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50)
]
RecordedReason = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=5, max_length=500), AfterValidator(given_reason)
]
ClinicalNarrative = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20_000)
]


class RadiologyOrderItemCreate(BaseModel):
    """Body for POST /radiology/order-items"""
    modality: str = Field(min_length=1, max_length=30)
    scan_type: str = Field(min_length=1, max_length=500)
    machine_id: MachineId | None = None
    #: Code on the hospital's diagnostic test list (0106); decides in-house or outsourced.
    test_code: str | None = Field(default=None, max_length=30)
    clinical_indication: str | None = Field(default=None, max_length=1000)
    contrast_used: bool = False


class RadiologyOrderItemOut(BaseModel):
    id: uuid.UUID
    order_id: uuid.UUID
    accession_number: str
    modality: str
    scan_type: str
    machine_id: str | None
    pacs_study_uid: str | None
    scheduled_at: datetime | None
    scan_completed_at: datetime | None = None
    status: str
    created_at: datetime
    processing: str = "in_house"
    partner_lab: str | None = None
    clinical_indication: str | None = None
    contrast_used: bool = False
    radiation_dose: str | None = None
    is_critical_finding: bool = False
    # Joined for the worklist (app.common.patient_brief + orders); absent on writes.
    priority: str | None = None
    patient_id: uuid.UUID | None = None
    patient_name: str | None = None
    patient_uhid: str | None = None
    patient_age_years: int | None = None
    patient_sex: str | None = None

    @field_validator("contrast_used", "is_critical_finding", mode="before")
    @classmethod
    def _coerce_null_bool(cls, v):
        return False if v is None else v

    model_config = ConfigDict(from_attributes=True)


class ScheduleRequest(BaseModel):
    """Body for PUT /radiology/order-items/{item_id}/schedule"""
    scheduled_at: AwareDatetime
    machine_id: MachineId


class RescheduleRequest(ScheduleRequest):
    """Move a booked scan while retaining the reason in the audit trail."""
    reason: RecordedReason


class CancelScanRequest(BaseModel):
    """Cancel an unperformed scan; completed clinical work is immutable."""
    reason: RecordedReason


class ScanCompletionRequest(BaseModel):
    """Body for PUT /radiology/order-items/{item_id}/scan-complete"""
    completed_at: AwareDatetime | None = None
    contrast_used: bool | None = None
    radiation_dose: str | None = Field(default=None, max_length=120)
    pacs_study_uid: str | None = Field(default=None, max_length=128)


class PacsMetadataUpdate(BaseModel):
    """Body for PATCH /radiology/order-items/{item_id}/pacs"""
    pacs_study_uid: str | None = Field(default=None, max_length=128)
    contrast_used: bool | None = None
    radiation_dose: str | None = Field(default=None, max_length=120)


class RadiologyOrderItemListOut(BaseModel):
    items: list[RadiologyOrderItemOut]
    page: int
    page_size: int
    total: int
    stage_counts: dict[str, int] | None = None


class RadiologyReportCreate(BaseModel):
    """Body for POST /radiology/order-items/{item_id}/reports (radiologist draft)."""
    findings: ClinicalNarrative
    impression: ClinicalNarrative
    pacs_study_uid: str | None = None
    is_critical: bool = False


class RadiologyReportSignOff(BaseModel):
    """Body for PUT /radiology/order-items/{item_id}/reports/sign-off"""
    findings: ClinicalNarrative | None = None
    impression: ClinicalNarrative | None = None
    is_critical: bool | None = None


class RadiologyReportAmend(BaseModel):
    """Body for PUT /radiology/order-items/{item_id}/reports/amend (formal addendum)."""
    findings: ClinicalNarrative | None = None
    impression: ClinicalNarrative | None = None
    amendment_reason: RecordedReason
    is_critical: bool | None = None


class RadiologyReportHistoryOut(BaseModel):
    """Response for GET /radiology/order-items/{item_id}/reports.

    Mirrors pathology's LabResultHistoryOut. Radiology had no read endpoint at
    all: a radiologist could draft (POST) and sign off (PUT), but the ordering
    doctor had no way to read what was written except the FHIR bundle, which
    returns only the current version wrapped in a DiagnosticReport.

    All versions, newest first. The history is the clinically interesting part —
    a preliminary read that was revised on final is exactly what a treating
    doctor needs to see, and `is_current` alone cannot show that it changed.
    """

    items: list["RadiologyReportOut"]


class RadiologyReportOut(BaseModel):
    id: uuid.UUID
    radiology_order_item_id: uuid.UUID
    version: int
    is_current: bool
    findings: str
    impression: str
    status: str
    is_critical: bool = False
    created_by: uuid.UUID
    created_at: datetime
    tat_minutes: int | None = None

    model_config = ConfigDict(from_attributes=True)


class RadiologyAttachmentOut(BaseModel):
    id: uuid.UUID
    facility_id: uuid.UUID
    order_id: uuid.UUID
    patient_id: uuid.UUID
    radiology_order_item_id: uuid.UUID | None = None
    file_key: str
    file_name: str
    mime_type: str
    file_size_bytes: int
    checksum_sha256: str
    uploaded_by: uuid.UUID
    uploaded_at: datetime
    download_url: str | None = None

    model_config = ConfigDict(from_attributes=True)


class RadiologyAttachmentListOut(BaseModel):
    items: list[RadiologyAttachmentOut]
    total: int
