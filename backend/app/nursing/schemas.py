"""backend/app/nursing/schemas.py -- /nursing request/response models (#390).

created_by comes from current_db_user, never the request body (same rule as
encounters/router.py and allergies/router.py).
"""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.common.enums import (
    ClinicalIncidentSeverity, ClinicalIncidentStatus, ClinicalIncidentType,
    IntakeOutputType, MedicationAdministrationStatus, NursingShift,
)
from app.common.given_reason import ClinicalText, OptionalClinicalText, OptionalReason


def _one_of(enum_cls: type) -> str:
    return " | ".join(sorted(enum_cls.values()))


def _past_time(value: datetime | None, name: str) -> datetime | None:
    """A clinical time that says its zone and has already happened.

    `datetime-local` gives "2026-12-24T12:25" with no zone. Read as UTC, that
    put every observation five and a half hours into the future on the chart,
    so a time without a zone is refused instead of guessed at. The few minutes
    allow for a ward PC whose clock runs fast.
    """
    if value is None:
        return None
    if value.tzinfo is None:
        raise ValueError(f"{name} must be sent with its time zone")
    if value > datetime.now(UTC) + timedelta(minutes=5):
        raise ValueError(f"{name} cannot be in the future")
    return value


class VitalsCreate(BaseModel):
    patient_id: UUID
    encounter_id: UUID | None = Field(
        default=None, description="OPD path. Exactly one of encounter_id/admission_id.")
    admission_id: UUID | None = Field(
        default=None, description="IPD path. Exactly one of encounter_id/admission_id.")
    measured_at: datetime | None = Field(
        default=None,
        description="Clinical time of measurement. Defaults to now. May be backdated "
                    "when a paper observation is transcribed.",
    )

    height_cm: Decimal | None = Field(default=None, ge=0, le=300)
    weight_kg: Decimal | None = Field(default=None, ge=0, le=700)
    waist_cm: Decimal | None = Field(default=None, ge=0, le=300)
    hip_cm: Decimal | None = Field(default=None, ge=0, le=300)

    temp_c: Decimal | None = Field(default=None, ge=20, le=45)
    pulse_bpm: int | None = Field(default=None, ge=0, le=350)
    resp_rate: int | None = Field(default=None, ge=0, le=120)
    bp_systolic: int | None = Field(default=None, ge=0, le=350)
    bp_diastolic: int | None = Field(default=None, ge=0, le=250)
    spo2_pct: int | None = Field(default=None, ge=0, le=100)
    pain_score: int | None = Field(default=None, ge=0, le=10)

    @field_validator("measured_at")
    @classmethod
    def _measured_in_the_past(cls, value: datetime | None) -> datetime | None:
        return _past_time(value, "Measured time")

    @model_validator(mode="after")
    def _exactly_one_context(self) -> "VitalsCreate":
        # Mirrors ck_vitals_encounter_or_admission. Checked here too so the
        # caller gets a 422 naming the problem rather than a 500 from the DB.
        if (self.encounter_id is None) == (self.admission_id is None):
            raise ValueError(
                "exactly one of encounter_id or admission_id must be set — vitals "
                "belong to an OPD encounter or an IPD admission, never both")
        return self

    @model_validator(mode="after")
    def _bp_pair(self) -> "VitalsCreate":
        if self.bp_systolic is not None and self.bp_diastolic is not None:
            if self.bp_diastolic >= self.bp_systolic:
                raise ValueError("Diastolic BP must be lower than systolic BP")
        return self

    @model_validator(mode="after")
    def _something_was_measured(self) -> "VitalsCreate":
        # A record with only a time showed a row of dashes on the chart, and
        # still ticked "Record baseline vital signs" on the admission checklist.
        if not any(getattr(self, name) is not None for name in (
            "height_cm", "weight_kg", "waist_cm", "hip_cm", "temp_c", "pulse_bpm", "resp_rate",
            "bp_systolic", "bp_diastolic", "spo2_pct", "pain_score",
        )):
            raise ValueError("Enter at least one reading")
        return self


class VitalsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    patient_id: UUID
    encounter_id: UUID | None
    admission_id: UUID | None
    measured_at: datetime

    height_cm: Decimal | None
    weight_kg: Decimal | None
    #: Derived server-side from height and weight; never accepted from the client.
    bmi: Decimal | None
    waist_cm: Decimal | None
    hip_cm: Decimal | None
    whr: Decimal | None

    temp_c: Decimal | None
    pulse_bpm: int | None
    resp_rate: int | None
    bp_systolic: int | None
    bp_diastolic: int | None
    spo2_pct: int | None
    pain_score: int | None

    created_by: UUID
    created_at: datetime


class MedicationAdministrationCreate(BaseModel):
    prescription_item_id: UUID
    admission_id: UUID
    patient_id: UUID
    status: str = Field(..., description=_one_of(MedicationAdministrationStatus))
    scheduled_at: datetime | None = None
    administered_at: datetime | None = Field(
        default=None, description="Defaults to now.")
    dose_given: str | None = None
    reason: OptionalReason = Field(
        default=None,
        description="Required for held and refused. An unexplained missed dose "
                    "cannot be reconstructed in an adverse-event review.",
    )
    notes: str | None = None
    route: str | None = None
    correction_of_id: UUID | None = None
    is_correction: bool = False
    correction_reason: OptionalReason = Field(
        default=None,
        description="Required when is_correction is True (minimum 10 characters).",
    )
    requires_acknowledgement: bool = False
    confirm_repeat: bool = Field(
        default=False,
        description="The nurse has seen that this medicine was given within the last hour and gives it again.",
    )

    @model_validator(mode="after")
    def _valid_status_and_reason(self) -> "MedicationAdministrationCreate":
        if self.status not in MedicationAdministrationStatus.values():
            raise ValueError(f"status must be one of: {_one_of(MedicationAdministrationStatus)}")
        if self.status == MedicationAdministrationStatus.ENTERED_IN_ERROR.value:
            if self.correction_of_id is None:
                raise ValueError("Only a correction can say that a dose was recorded by mistake")
            # One explanation is enough: the correction's own.
            self.reason = self.reason or self.correction_reason
        if self.status != MedicationAdministrationStatus.GIVEN.value:
            if self.reason is None or not self.reason.strip():
                raise ValueError(f"reason is required when status is '{self.status}'")
        if self.is_correction or self.correction_of_id is not None:
            if self.correction_of_id is None:
                raise ValueError("correction_of_id is required for a dose correction")
            if not self.correction_reason or len(self.correction_reason.strip()) < 10:
                raise ValueError("correction_reason of at least 10 characters is required for a dose correction")
            self.is_correction = True
        return self


class MedicationAdministrationAcknowledge(BaseModel):
    notes: str | None = None


class MedicationAdministrationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    prescription_item_id: UUID
    admission_id: UUID
    patient_id: UUID
    scheduled_at: datetime | None
    administered_at: datetime
    status: str
    dose_given: str | None
    reason: str | None
    notes: str | None
    created_by: UUID
    created_at: datetime

    #: Denormalised from prescription_items so an eMAR row can name its drug.
    #: Nullable because the join is a LEFT join — a dose that was given stays
    #: on the record even if its prescription item is gone.
    medicine_name: str | None = None
    #: What was PRESCRIBED. `dose_given` above is what the nurse recorded.
    dosage: str | None = None
    route: str | None = None
    priority: str | None = None

    correction_of_id: UUID | None = None
    is_correction: bool = False
    correction_reason: str | None = None
    requires_acknowledgement: bool = False
    acknowledged_by: UUID | None = None
    acknowledged_at: datetime | None = None
    administered_by_name: str | None = None
    acknowledged_by_name: str | None = None


class IntakeOutputCreate(BaseModel):
    admission_id: UUID
    entry_type: str = Field(..., description=_one_of(IntakeOutputType))
    volume_ml: int = Field(..., gt=0, description="Always positive; direction comes from entry_type.")
    recorded_at: datetime | None = None
    notes: str | None = None

    @model_validator(mode="after")
    def _valid_type(self) -> "IntakeOutputCreate":
        if self.entry_type not in IntakeOutputType.values():
            raise ValueError(f"entry_type must be one of: {_one_of(IntakeOutputType)}")
        _past_time(self.recorded_at, "Recorded time")
        return self


class IntakeOutputOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    admission_id: UUID
    recorded_at: datetime
    entry_type: str
    volume_ml: int
    notes: str | None
    created_by: UUID
    created_by_name: str | None = None
    created_at: datetime


class FluidBalanceOut(BaseModel):
    """Running totals for one admission, with the entries behind them, newest
    first. Direction is decided by entry_type, which is why volume_ml is stored
    unsigned."""

    admission_id: UUID
    total_intake_ml: int
    total_output_ml: int
    net_ml: int
    entries: list[IntakeOutputOut]


# ============================================================ order check-off (#210)

class OrderTaskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    patient_id: UUID
    encounter_id: UUID | None = None
    order_type: str
    priority: str
    status: str
    ordered_at: datetime
    accepted_at: datetime | None
    accepted_by: UUID | None
    completed_at: datetime | None
    completed_by: UUID | None
    completion_note: str | None
    order_number: str | None = None
    # Who the order is for. A nurse must confirm the patient before acting on
    # an order; the queue showed "-" in the Patient column (QA 10 Oct 2026).
    patient_name: str | None = None
    patient_uhid: str | None = None
    patient_age_years: int | None = None
    patient_sex: str | None = None
    ward_id: UUID | None = None
    ward_name: str | None = None
    bed_number: str | None = None


class OrderCompleteRequest(BaseModel):
    note: str | None = Field(
        default=None,
        description="Optional. What is worth saying about how it went — "
                    "an unremarkable completion needs no comment.",
    )


# ============================================================ incidents (#236)

# A ward PC's clock running a few minutes fast must not refuse "just now".
_CLOCK_SKEW = timedelta(minutes=5)


def _aware(value: datetime) -> datetime:
    # A naive time from the browser is taken as UTC, as the column stores it.
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


class IncidentReport(BaseModel):
    incident_type: str = Field(..., description=_one_of(ClinicalIncidentType))
    severity: str = Field(
        ..., description=_one_of(ClinicalIncidentSeverity)
        + " — harm that REACHED the patient, not harm risked. An event that "
          "never reached them is incident_type='near_miss'.")
    occurred_at: datetime
    description: str = Field(..., min_length=1)
    immediate_action: str = Field(
        ..., min_length=1,
        description="What was done for the patient straight away. Required — "
                    "an incident with no recorded response is the one a review "
                    "cannot defend.")

    patient_id: UUID | None = Field(
        default=None,
        description="Optional. A sharps injury to staff, or equipment found "
                    "faulty before use, has no patient.")
    admission_id: UUID | None = None
    department_id: UUID | None = None
    ward_id: UUID | None = None
    reported_at: datetime | None = Field(
        default=None, description="Defaults to now. Must not precede occurred_at.")

    @model_validator(mode="after")
    def _valid_enums_and_times(self) -> "IncidentReport":
        if self.incident_type not in ClinicalIncidentType.values():
            raise ValueError(f"incident_type must be one of: {_one_of(ClinicalIncidentType)}")
        if self.severity not in ClinicalIncidentSeverity.values():
            raise ValueError(f"severity must be one of: {_one_of(ClinicalIncidentSeverity)}")
        if self.reported_at is not None and self.reported_at < self.occurred_at:
            raise ValueError("reported_at cannot precede occurred_at")
        # An incident is reported after it happens. A future occurred_at used
        # to reach the database, where reported_at (defaulting to now) broke
        # 0046's reported_at >= occurred_at CHECK: HTTP 500 (QA 12 Oct 2026).
        latest = datetime.now(UTC) + _CLOCK_SKEW
        if _aware(self.occurred_at) > latest:
            raise ValueError("The time the incident occurred cannot be in the future")
        if self.reported_at is not None and _aware(self.reported_at) > latest:
            raise ValueError("The report time cannot be in the future")
        return self


class IncidentReviewRequest(BaseModel):
    status: str = Field(..., description=_one_of(ClinicalIncidentStatus))
    root_cause: OptionalClinicalText = Field(default=None, max_length=4000)
    corrective_action: OptionalClinicalText = Field(
        default=None,
        max_length=4000,
        description="Both this and root_cause are required to close. A register "
                    "of closed incidents with no findings teaches nobody anything.")

    @model_validator(mode="after")
    def _valid_status(self) -> "IncidentReviewRequest":
        if self.status not in ClinicalIncidentStatus.values():
            raise ValueError(f"status must be one of: {_one_of(ClinicalIncidentStatus)}")
        return self


class IncidentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    facility_id: UUID
    department_id: UUID | None
    ward_id: UUID | None
    patient_id: UUID | None
    admission_id: UUID | None
    incident_type: str
    severity: str
    status: str
    occurred_at: datetime
    reported_at: datetime
    description: str
    immediate_action: str
    reported_by: UUID
    #: Resolved for display: the register showed the first letters of an id.
    reported_by_name: str | None = None
    ward_name: str | None = None
    ward_name_hi: str | None = None
    department_name: str | None = None
    department_name_hi: str | None = None
    #: Not sent to an auditor, who reads the register and not the chart.
    patient_name: str | None = None
    patient_identifier: str | None = None
    reviewed_by: UUID | None
    reviewed_by_name: str | None = None
    reviewed_at: datetime | None
    root_cause: str | None
    corrective_action: str | None


class HandoverNoteCreate(BaseModel):
    """One SBAR shift handover.

    All four SBAR fields are required here even though the columns are
    nullable. The columns predate any writer; the structure is the safety
    mechanism, and a handover with the assessment left blank is the one nobody
    can act on. Loosen this only with a clinical reason, not to make a form
    easier to submit.
    """

    admission_id: UUID
    shift: NursingShift
    situation: ClinicalText = Field(min_length=5, max_length=4000)
    background: ClinicalText = Field(min_length=5, max_length=4000)
    assessment: ClinicalText = Field(min_length=5, max_length=4000)
    recommendation: ClinicalText = Field(min_length=5, max_length=4000)
    handed_over_to: UUID = Field(
        description="The receiving nurse. A handover to nobody is a note, not a handover.",
    )


class HandoverNoteOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    admission_id: UUID
    shift: str
    situation: str | None
    background: str | None
    assessment: str | None
    recommendation: str | None
    handed_over_to: UUID
    #: Who handed over. Resolved for display so the ward board does not have to
    #: fetch a user per row.
    handed_over_to_name: str | None = None
    created_by: UUID
    created_by_name: str | None = None
    created_at: datetime


class HandoverNoteListOut(BaseModel):
    items: list[HandoverNoteOut]


class HandoverCandidateOut(BaseModel):
    """A colleague a nurse can hand a patient over to.

    Narrower than UserOut on purpose, and for the same reason the pharmacy
    adjustment picker has its own route: GET /users is gated `admin`, so the
    handover form could not list anybody and fell back to asking a nurse to
    paste a user UUID at the end of a shift.
    """

    model_config = ConfigDict(from_attributes=True)

    id: UUID
    full_name: str
    designation: str | None


class HandoverCandidateListOut(BaseModel):
    items: list[HandoverCandidateOut]
