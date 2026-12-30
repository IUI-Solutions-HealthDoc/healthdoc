"""
Request/response shapes for the lab API (#166, #184, #218).
JSON field names = column names, snake_case, no renaming layer (Master Schema §4.2).
"""
import uuid
from datetime import datetime
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints

from app.common.given_reason import GivenReason, clinical_text


class LabOrderItemCreate(BaseModel):
    """Body for POST /pathology/order-items"""
    test_code: str | None = None
    test_name: str
    sample_type: str
    department_id: uuid.UUID | None = None
    estimated_minutes: int | None = None


class LabOrderItemOut(BaseModel):
    """Response shape - always includes id AND the business identifier (accession_number)."""
    id: uuid.UUID
    order_id: uuid.UUID
    accession_number: str
    test_code: str | None
    test_name: str
    sample_type: str
    barcode: str | None = None
    collected_at: datetime | None = None
    department_id: uuid.UUID | None
    status: str
    estimated_minutes: int | None
    created_at: datetime
    processing: str = "in_house"
    partner_lab: str | None = None
    specimen_status: str = "pending_collection"
    rejection_reason: str | None = None
    recollected_from_id: uuid.UUID | None = None
    # Joined for the worklist (app.common.patient_brief + orders/users); absent on writes.
    patient_id: uuid.UUID | None = None
    patient_name: str | None = None
    patient_uhid: str | None = None
    patient_age_years: int | None = None
    patient_sex: str | None = None
    order_number: str | None = None
    priority: str | None = None
    ordered_at: datetime | None = None
    ordered_by_name: str | None = None

    model_config = ConfigDict(from_attributes=True)


class SampleCollectionRequest(BaseModel):
    """Body for PUT /pathology/order-items/{id}/sample-collection"""
    barcode: str = Field(..., min_length=1, max_length=50)
    collected_at: datetime | None = None


class LabOrderItemListOut(BaseModel):
    """Matches the shared list-endpoint shape (Master Schema §4.3)."""
    items: list[LabOrderItemOut]
    page: int
    page_size: int
    total: int


class LabResultCreate(BaseModel):
    """Body for POST /pathology/order-items/{item_id}/results (technician entry)."""
    result_data: dict = Field(min_length=1)
    remarks: str | None = None


class LabResultVerify(BaseModel):
    """Body for PUT /pathology/order-items/{item_id}/results/verify (pathologist approval)."""
    result_data: dict | None = None
    remarks: str | None = None


class LabResultReturn(BaseModel):
    """Body for PUT /pathology/order-items/{item_id}/results/return."""
    reason: GivenReason = Field(..., min_length=1)


class LabResultAmend(BaseModel):
    """Body for PUT /pathology/order-items/{item_id}/results/amend (#218)."""
    result_data: dict | None = None
    remarks: str | None = None
    amendment_reason: GivenReason = Field(..., min_length=1)


class LabResultOut(BaseModel):
    id: uuid.UUID
    lab_order_item_id: uuid.UUID
    version: int
    is_current: bool
    result_data: dict
    remarks: str | None
    amendment_reason: str | None = None
    status: str
    created_by: uuid.UUID
    created_at: datetime
    tat_minutes: int | None = None
    created_by_name: str | None = None
    #: Who approved it, for a corrected result.
    approved_by_name: str | None = None

    model_config = ConfigDict(from_attributes=True)


class LabCorrectionOut(BaseModel):
    """A change to a released result: waiting for, or decided by, a second person."""
    id: uuid.UUID
    lab_order_item_id: uuid.UUID
    accession_number: str
    test_name: str
    test_code: str | None = None
    patient_name: str | None = None
    patient_uhid: str | None = None
    status: str
    amendment_reason: str
    requested_at: datetime
    requested_by_name: str | None = None
    decided_at: datetime | None = None
    decided_by_name: str | None = None
    decision_note: str | None = None
    #: None outside the lab: the released value stands until the change is approved.
    released_data: dict | None = None
    proposed_data: dict | None = None
    remarks: str | None = None
    can_approve: bool = False
    can_reject: bool = False
    #: False when nobody else here has a title that may approve it.
    approver_exists: bool = True


class LabCorrectionListOut(BaseModel):
    items: list[LabCorrectionOut]


class LabCorrectionReject(BaseModel):
    """Body for POST /pathology/result-corrections/{correction_id}/reject."""
    reason: GivenReason = Field(min_length=1, max_length=500)


class LabResultHistoryOut(BaseModel):
    """Response for GET /pathology/order-items/{item_id}/results/history (#218)."""
    items: list[LabResultOut]
    pending_correction: LabCorrectionOut | None = None


class TATByTestOut(BaseModel):
    test_name: str
    sample_count: int
    avg_tat_minutes: float | None
    median_tat_minutes: float | None


class StatusCountOut(BaseModel):
    status: str
    count: int


class PanicFrequencyOut(BaseModel):
    test_name: str
    critical_count: int
    total_count: int
    panic_rate_pct: float


class LabMISSummaryOut(BaseModel):
    """Response for GET /pathology/mis/summary (#231)."""
    date_from: datetime
    date_to: datetime
    tat_by_test: list[TATByTestOut]
    order_counts_by_status: list[StatusCountOut]
    total_orders: int
    total_results: int
    panic_frequency: list[PanicFrequencyOut]


class LabAnalyteOut(BaseModel):
    id: uuid.UUID
    test_code: str
    analyte_code: str
    analyte_name: str
    value_type: str
    unit: str | None = None
    reference_low: float | None = None
    reference_high: float | None = None
    critical_low: float | None = None
    critical_high: float | None = None
    sex: str | None = None
    age_min_days: int | None = None
    age_max_days: int | None = None
    display_order: int = 0
    is_required: bool
    version: int

    model_config = ConfigDict(from_attributes=True)


class LabAnalyteCreate(BaseModel):
    test_code: str = Field(..., min_length=1, max_length=50)
    analyte_code: str = Field(..., min_length=1, max_length=50)
    analyte_name: str = Field(..., min_length=1, max_length=120)
    value_type: str = Field(default="numeric", pattern="^(numeric|text|boolean)$")
    unit: str | None = Field(default=None, max_length=30)
    reference_low: float | None = None
    reference_high: float | None = None
    critical_low: float | None = None
    critical_high: float | None = None
    sex: str | None = Field(default=None, pattern="^(male|female|other|all)$")
    age_min_days: int | None = Field(default=None, ge=0)
    age_max_days: int | None = Field(default=None, ge=0)
    display_order: int = Field(default=0, ge=0)
    is_required: bool = True


class LabAnalyteUpdate(BaseModel):
    analyte_name: str | None = Field(default=None, min_length=1, max_length=120)
    unit: str | None = Field(default=None, max_length=30)
    reference_low: float | None = None
    reference_high: float | None = None
    critical_low: float | None = None
    critical_high: float | None = None
    sex: str | None = Field(default=None, pattern="^(male|female|other|all)$")
    age_min_days: int | None = Field(default=None, ge=0)
    age_max_days: int | None = Field(default=None, ge=0)
    display_order: int | None = Field(default=None, ge=0)
    is_required: bool | None = None


class LisIngestRequest(BaseModel):
    """Structured LIS / analyzer ingest payload keyed by barcode or accession_number."""
    barcode: str | None = None
    accession_number: str | None = None
    analyzer_id: str | None = Field(default=None, max_length=100)
    results: dict = Field(..., min_length=1)
    remarks: str | None = None


class LabAnalyteListOut(BaseModel):
    items: list[LabAnalyteOut]


class SpecimenRejectRequest(BaseModel):
    """Body for POST /pathology/order-items/{id}/specimen/reject."""
    rejection_reason: str = Field(..., min_length=1, max_length=50)
    notes: str | None = None


class SpecimenCollectRequest(BaseModel):
    """Body for POST /pathology/order-items/{id}/specimen/collect."""
    barcode: str = Field(..., min_length=1, max_length=50)
    collected_at: datetime | None = None


class LabSpecimenEventOut(BaseModel):
    """Response shape for specimen lifecycle audit events."""
    id: uuid.UUID
    lab_order_item_id: uuid.UUID
    event_type: str
    rejection_reason: str | None = None
    notes: str | None = None
    performed_by: uuid.UUID
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class CriticalAlertOut(BaseModel):
    """Response shape for durable panic / critical laboratory alert."""
    id: uuid.UUID
    facility_id: uuid.UUID
    patient_id: uuid.UUID
    visit_id: uuid.UUID | None = None
    order_id: uuid.UUID
    test_code: str
    analyte_code: str
    analyte_name: str
    value: float
    unit: str | None = None
    critical_low: float | None = None
    critical_high: float | None = None
    severity: str
    status: str
    acknowledged_by: uuid.UUID | None = None
    acknowledged_at: datetime | None = None
    acknowledgement_note: str | None = None
    created_at: datetime
    patient_name: str | None = None
    patient_uhid: str | None = None
    ward_name: str | None = None
    #: The number printed on the sample or scan, which staff can look up.
    accession_number: str | None = None
    #: The lab took this value back before release and enters it again.
    taken_back: bool = False

    model_config = ConfigDict(from_attributes=True)


class CriticalAlertAcknowledgeRequest(BaseModel):
    """Body for POST /pathology/critical-alerts/{alert_id}/acknowledge."""
    #: What was done about the value. An alert closed without a word leaves the
    #: next shift guessing whether anybody acted on it.
    acknowledgement_note: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=10, max_length=500),
        AfterValidator(clinical_text),
    ]


class CriticalAlertListOut(BaseModel):
    """List response for critical alerts."""
    items: list[CriticalAlertOut]
    cursor: str | None = None
    total: int
