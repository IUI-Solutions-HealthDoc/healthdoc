"""Emergency registration schemas — THID issuance and THID→UHID promotion (W5-01)."""
from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.common.enums import Sex
from app.common.given_reason import GivenReason, OptionalReason
from app.patients.schemas import _normalise_mobile, _validate_full_name


class EmergencyPatientCreate(BaseModel):
    full_name: str | None = None      # often unknown at arrival
    sex: str
    age_years: int | None = Field(default=None, ge=0, le=150)
    mobile: str | None = None
    # facility_id removed from payload (blocker 3 equivalent) — sourced from
    # current_db_user.facility_id in the router so a nurse at facility A
    # cannot register an emergency patient into facility B.

    @field_validator("full_name")
    @classmethod
    def _name_or_unknown(cls, value: str | None) -> str | None:
        """Blank means unknown. A name that was given follows the desk's rule:
        "12345" became a chart, and later a UHID, under a number."""
        return _validate_full_name(value) if value and value.strip() else None

    # The same rule as desk registration: an emergency contact number is the
    # one most likely to be needed in a hurry, so it is the worst one to store
    # unreachable.
    _validate_mobile = field_validator("mobile")(_normalise_mobile)

    @model_validator(mode="after")
    def _age_estimate_required(self) -> "EmergencyPatientCreate":
        if self.age_years is None:
            raise ValueError("age_years (estimate) is required when dob is unknown")
        if self.sex not in Sex.values():
            raise ValueError(f"sex must be one of: {', '.join(sorted(Sex.values()))}")
        return self


class EmergencyPatientOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    thid: str | None
    uhid: str | None
    full_name: str
    sex: str
    age_years: int | None
    identity_path: str
    identity_status: str
    facility_id: uuid.UUID


class PromotionRequest(BaseModel):
    """Body for POST /emergency/patients/{id}/promote."""
    reason: OptionalReason = None


class UnmergeRequest(BaseModel):
    """Body for POST /emergency/patients/promotions/{merge_id}/unmerge."""
    reason: OptionalReason = None


class PromotionOut(BaseModel):
    """Response for promote/approve/unmerge endpoints."""
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    source_type: str
    source_patient_id: uuid.UUID
    target_patient_id: uuid.UUID
    requested_by: uuid.UUID
    requested_at: datetime
    approved_by: uuid.UUID | None
    approved_at: datetime | None
    status: str
    reason: str | None
    unmerge_reason: str | None


class PromotionCase(BaseModel):
    """The latest promotion of one chart, with names instead of ids."""

    id: uuid.UUID
    status: str
    reason: str | None = None
    requested_by_name: str | None = None
    requested_at: datetime
    approved_by_name: str | None = None
    approved_at: datetime | None = None
    #: Maker-checker, decided here so the screen can say it before the click.
    can_approve: bool
    can_unmerge: bool


class IdentityCase(BaseModel):
    """A chart on a temporary number, or one that was given a permanent UHID."""

    patient_id: uuid.UUID
    thid: str | None = None
    uhid: str | None = None
    full_name: str
    sex: str | None = None
    age_years: int | None = None
    registered_at: datetime
    promotion: PromotionCase | None = None


class IdentityCases(BaseModel):
    to_request: list[IdentityCase]
    pending: list[IdentityCase]
    approved: list[IdentityCase]


class EmergencyWorklistItem(BaseModel):
    """Active emergency arrival item for clinicians without requiring an OPD token."""
    model_config = ConfigDict(from_attributes=True)

    visit_id: uuid.UUID
    visit_number: str
    patient_id: uuid.UUID
    thid: str | None = None
    uhid: str | None = None
    full_name: str
    age_years: int | None = None
    sex: str
    arrival_time: datetime
    status: str
    visit_type: str = "emergency"
    #: Open longer than EMERGENCY_STALE_HOURS: almost always a visit nobody
    #: closed. Shown apart for review; never closed automatically, since
    #: whether the patient was treated is a clinical record, not a timer.
    stale: bool = False
    #: From triage. None until a nurse has triaged the patient.
    acuity_level: str | None = None
    chief_complaint: str | None = None
    #: When a doctor opened the consultation, also for a patient nobody triaged.
    seen_at: datetime | None = None
    #: The doctor ordered admission; the patient is waiting for a bed.
    admission_ordered: bool = False


# ---------------------------------------------------------------------------
# HD-18: ED Triage and Tracking Schemas
# ---------------------------------------------------------------------------

VALID_ACUITIES = {"resuscitation", "emergent", "urgent", "non_urgent"}
VALID_TRIAGE_STATUSES = {"waiting", "in_treatment", "admitted", "discharged", "lwbs"}
VALID_DISPOSITIONS = {"admit", "discharge", "lwbs", "transfer"}


class EmergencyTriageCreate(BaseModel):
    patient_id: uuid.UUID
    visit_id: uuid.UUID
    acuity_level: str = Field(..., description="resuscitation | emergent | urgent | non_urgent")
    chief_complaint: str = Field(..., min_length=1, max_length=500)
    triage_notes: str | None = None
    assigned_doctor_id: uuid.UUID | None = None
    assigned_bay: str | None = Field(default=None, max_length=50)
    triaged_at: datetime | None = None

    @field_validator("chief_complaint")
    @classmethod
    def _complaint_has_words(cls, value: str) -> str:
        # A single space saved as the chief complaint (QA 16 Oct 2026).
        if not value.strip():
            raise ValueError("Enter the chief complaint")
        return value.strip()

    @model_validator(mode="after")
    def _validate_acuity(self) -> "EmergencyTriageCreate":
        if self.acuity_level not in VALID_ACUITIES:
            raise ValueError(f"acuity_level must be one of: {', '.join(sorted(VALID_ACUITIES))}")
        return self


class EmergencyTriageUpdate(BaseModel):
    status: str | None = None
    assigned_doctor_id: uuid.UUID | None = None
    assigned_bay: str | None = None
    clinician_seen: bool | None = None
    disposition: str | None = None
    disposition_notes: str | None = None
    recommended_ward_id: uuid.UUID | None = None
    # Discharging a priority 1/2 patient home must be deliberate.
    confirm_high_acuity_discharge: bool = False

    @model_validator(mode="after")
    def _validate_update(self) -> "EmergencyTriageUpdate":
        if self.status is not None and self.status not in VALID_TRIAGE_STATUSES:
            raise ValueError(f"status must be one of: {', '.join(sorted(VALID_TRIAGE_STATUSES))}")
        if self.disposition is not None and self.disposition not in VALID_DISPOSITIONS:
            raise ValueError(f"disposition must be one of: {', '.join(sorted(VALID_DISPOSITIONS))}")
        return self


class EmergencyReTriageRequest(BaseModel):
    new_acuity: str = Field(..., description="resuscitation | emergent | urgent | non_urgent")
    reason: GivenReason = Field(..., min_length=10, description="Mandatory clinical justification for acuity change.")

    @field_validator("reason")
    @classmethod
    def _reason_has_words(cls, value: str) -> str:
        if len(value.strip()) < 10:
            raise ValueError("Give at least 10 characters of clinical justification")
        return value.strip()

    @model_validator(mode="after")
    def _validate_re_triage(self) -> "EmergencyReTriageRequest":
        if self.new_acuity not in VALID_ACUITIES:
            raise ValueError(f"new_acuity must be one of: {', '.join(sorted(VALID_ACUITIES))}")
        return self


class EmergencyTriageLogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    triage_id: uuid.UUID
    previous_acuity: str
    new_acuity: str
    reason: str
    changed_by: uuid.UUID
    changed_at: datetime


class EmergencyTriageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    facility_id: uuid.UUID
    patient_id: uuid.UUID
    visit_id: uuid.UUID
    acuity_level: str
    chief_complaint: str
    triage_notes: str | None = None
    assigned_doctor_id: uuid.UUID | None = None
    assigned_bay: str | None = None
    status: str
    triaged_at: datetime
    triaged_by: uuid.UUID
    clinician_seen_at: datetime | None = None
    door_to_clinician_minutes: int | None = None
    disposition: str | None = None
    disposition_at: datetime | None = None
    disposition_notes: str | None = None
    created_at: datetime
    patient_name: str | None = None
    patient_identifier: str | None = None
    patient_age_years: int | None = None
    patient_sex: str | None = None
    visit_number: str | None = None
    arrived_at: datetime | None = None
    doctor_name: str | None = None
    awaiting_bed: bool = False
    logs: list[EmergencyTriageLogOut] = []


class EmergencyMetricsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    active_census: int
    waiting_count: int
    in_treatment_count: int
    boarding_count: int = 0
    resuscitation_count: int
    emergent_count: int
    urgent_count: int
    non_urgent_count: int
    avg_door_to_clinician_minutes: float | None = None
    door_to_clinician_window_hours: int | None = None
    awaiting_triage_count: int = 0
    #: Both over the same window as door-to-clinician.
    lwbs_count: int
    arrivals_count: int = 0

