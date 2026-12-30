"""backend/app/orders/schemas.py -- request/response models for order creation. Field names match DB columns (schema doc §4.2)."""
from __future__ import annotations

import re
from datetime import date, datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator

from app.common.business_date import latest_date_anywhere
from app.common.given_reason import GivenReason, OptionalReason

_SC_ONLY_INSULIN_PATTERN = re.compile(
    r"\b(lantus|glargine|detemir|degludec|aspart|lispro|mixtard|humalog|novorapid|tresiba|toujeo|levemir|novomix|apidra|insulatard)\b",
    re.IGNORECASE,
)
_INJECTION_NAME_PATTERN = re.compile(r"\b(inj\.?|injection)\b", re.IGNORECASE)
_MULTI_DOSE_SCHEDULE_PATTERN = re.compile(
    r"\b(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?\b"
)
_SINGLE_DOSE_FREQUENCIES = frozenset({"STAT", "ONCE", "SINGLE", "SINGLE DOSE"})
_ONCE_OR_DAILY_FREQUENCIES = frozenset({"STAT", "ONCE", "SINGLE", "SINGLE DOSE", "OD"})


def normalize_route(route: str | None) -> str:
    return (route or "").strip().lower()


def validate_route_for_medicine(
    medicine_name: str,
    route: str | None,
    *,
    form: str | None = None,
    generic_name: str | None = None,
) -> str | None:
    """Return an error message if route conflicts with medicine form or insulin class."""
    r = normalize_route(route)
    if not r:
        return None
    combined_name = f"{medicine_name} {generic_name or ''}"
    is_sc_insulin = bool(_SC_ONLY_INSULIN_PATTERN.search(combined_name))
    is_injection = (form or "").strip().lower() == "injection" or bool(
        _INJECTION_NAME_PATTERN.search(medicine_name)
    )
    if is_sc_insulin and r in ("iv", "intravenous", "oral", "po"):
        return (
            f"'{medicine_name}' is a subcutaneous-only insulin and cannot be prescribed via '{route}' route (use SC / subcutaneous)."
        )
    if is_injection and r in ("oral", "po"):
        return f"Oral route is not valid for injectable medicine '{medicine_name}'."
    return None


class OrderCreate(BaseModel):
    encounter_id: UUID
    patient_id: UUID
    #: Ignored — the order is attributed to the authenticated caller. Optional
    #: rather than removed so existing callers keep validating; the router
    #: refuses a value that disagrees with the caller's own id.
    #:
    #: This was REQUIRED and was written straight through to orders.created_by,
    #: so any caller could file a lab test or scan under a colleague's name —
    #: while this module's own docstring said "created_by comes from
    #: current_db_user, never the request body".
    created_by: UUID | None = None
    order_type: str = Field(..., description="lab | radiology | pharmacy | procedure | blood")
    priority: str = Field(default="routine", description="routine | urgent | stat")
    ordered_at: datetime | None = None
    #: The test, scan or procedure by name; the only record of it when the
    #: work goes to an outside centre.
    requested_item: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] | None = None


class OrderOut(BaseModel):
    id: UUID
    order_number: str
    encounter_id: UUID
    patient_id: UUID
    facility_id: UUID
    order_type: str
    priority: str
    status: str
    # None means an old idempotency snapshot predating this field. Clients
    # must re-read the order, never guess that a missing mode is internal.
    fulfilment_mode: Literal["internal", "external_referral"] | None = None
    completed_at: datetime | None = None
    ordered_at: datetime
    created_at: datetime
    updated_at: datetime
    #: The test, scan or procedure that was ordered, and the number on its
    #: sample or film. Only the encounter's order list fills them in.
    item_name: str | None = None
    accession_number: str | None = None
    requested_item: str | None = None
    model_config = {"from_attributes": True}


class OrderListOut(BaseModel):
    items: list[OrderOut]


class ExternalReferralOut(OrderOut):
    patient_name: str
    patient_identifier: str | None
    visit_number: str
    result_count: int
    last_received_at: datetime | None


class ExternalReferralListOut(BaseModel):
    items: list[ExternalReferralOut]
    total: int
    limit: int
    offset: int


class ExternalResultCreate(BaseModel):
    provider_name: str | None = Field(default=None, max_length=500)
    summary: str = Field(min_length=1, max_length=10_000)
    result_file_id: UUID | None = None
    observed_on: date | None = None

    @field_validator("provider_name", "summary")
    @classmethod
    def strip_non_blank_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("must not be blank")
        return normalized

    @field_validator("observed_on")
    @classmethod
    def observed_date_cannot_be_future(cls, value: date | None) -> date | None:
        if value is not None and value > latest_date_anywhere():
            raise ValueError("observed_on cannot be in the future")
        return value


class ExternalResultOut(BaseModel):
    id: UUID
    order_id: UUID
    provider_name: str | None
    summary: str
    result_file_id: UUID | None
    observed_on: date | None
    recorded_by: UUID
    recorded_by_name: str | None = None
    recorded_at: datetime
    created_at: datetime
    model_config = {"from_attributes": True}


class ExternalResultListOut(BaseModel):
    items: list[ExternalResultOut]


class PrescriptionItemCreate(BaseModel):
    medicine_item_id: UUID | None = None
    medicine_name: str
    dosage: str | None = None
    frequency: str | None = None
    #: A year at most: 400 days of an antibiotic went through (29 Dec 2026).
    duration_days: int | None = Field(default=None, ge=1, le=365)
    route: str | None = None
    instructions: str | None = None
    priority: str = "routine"
    #: Required when a retry is needed after the first save came back
    #: with an allergy conflict (app.allergies.service.AllergyConflict).
    #: Ignored if there was no conflict. Anaphylaxis can never be
    #: overridden regardless of what's passed here.
    override_reason: OptionalReason = None

    @field_validator("dosage")
    @classmethod
    def _dose_has_a_unit(cls, v: str | None) -> str | None:
        # "INJ PARACIP · 45" — 45 what? A bare number on an injection can be
        # read as mg or mL, a tenfold difference (QA Dec 2026).
        if v is not None and re.fullmatch(r"\s*[\d.,/\s-]+\s*", v):
            raise ValueError("Give the dose with its unit, e.g. 500 mg, 2 mL or 1 tab")
        return v

    @model_validator(mode="after")
    def _validate_clinical_consistency(self) -> "PrescriptionItemCreate":
        route_err = validate_route_for_medicine(self.medicine_name, self.route)
        if route_err:
            raise ValueError(route_err)

        freq = (self.frequency or "").strip().upper()
        if freq in _SINGLE_DOSE_FREQUENCIES and self.duration_days is not None and self.duration_days > 1:
            raise ValueError(
                f"Frequency '{self.frequency}' is a single-dose order and cannot have duration_days > 1."
            )

        if self.dosage and freq in _ONCE_OR_DAILY_FREQUENCIES:
            match = _MULTI_DOSE_SCHEDULE_PATTERN.search(self.dosage)
            if match:
                nonzero_slots = sum(
                    1 for g in match.groups() if g is not None and float(g) > 0
                )
                if nonzero_slots >= 2:
                    raise ValueError(
                        f"Multi-times-daily dosage pattern '{match.group(0)}' conflicts with frequency '{self.frequency}'."
                    )
        return self


class PrescriptionCreate(BaseModel):
    encounter_id: UUID
    notes: str | None = None
    items: list[PrescriptionItemCreate]

    @model_validator(mode="after")
    def _no_duplicate_medicines(self) -> "PrescriptionCreate":
        seen_item_ids: set[UUID] = set()
        seen_names: set[str] = set()
        for item in self.items:
            if item.medicine_item_id is not None:
                if item.medicine_item_id in seen_item_ids:
                    raise ValueError(
                        f"Duplicate medicine in prescription: '{item.medicine_name}'"
                    )
                seen_item_ids.add(item.medicine_item_id)
            norm_name = item.medicine_name.strip().lower()
            if norm_name:
                if norm_name in seen_names:
                    raise ValueError(
                        f"Duplicate medicine in prescription: '{item.medicine_name}'"
                    )
                seen_names.add(norm_name)
        return self


class PrescriptionItemOut(BaseModel):
    id: UUID
    prescription_id: UUID
    medicine_item_id: UUID | None
    medicine_name: str
    dosage: str | None
    frequency: str | None
    duration_days: int | None
    route: str | None
    instructions: str | None
    status: str
    priority: str = "routine"
    allergy_override_reason: str | None
    allergy_override_by: UUID | None
    stopped_at: datetime | None = None
    stopped_by_name: str | None = None
    stop_reason: str | None = None
    model_config = {"from_attributes": True}


class MedicineStop(BaseModel):
    """Body for POST /orders/prescriptions/items/{item_id}/stop."""
    model_config = {"extra": "forbid"}

    reason: GivenReason = Field(max_length=500)


class PrescriptionOut(BaseModel):
    id: UUID
    encounter_id: UUID
    facility_id: UUID
    patient_id: UUID
    notes: str | None
    created_at: datetime
    updated_at: datetime
    items: list[PrescriptionItemOut]
    #: Non-blocking. A rule-based interaction match among the ingredients
    #: on this prescription -- unlike an allergy conflict, this never
    #: prevents the save; it's surfaced so the clinician can review.
    interaction_warnings: list[str] = []
    # Who it is for, so the pharmacist checks the person, not an id.
    patient_name: str | None = None
    patient_uhid: str | None = None
    patient_age_years: int | None = None
    patient_sex: str | None = None
    #: The person asking may stop its medicines (see app.orders.stopping).
    can_stop: bool = False
    model_config = {"from_attributes": True}


class PrescriptionListOut(BaseModel):
    items: list[PrescriptionOut]


class ResultWorklistItemOut(BaseModel):
    """One lab or radiology order item on a doctor's results worklist.

    `encounter_id` is carried deliberately: doctor_reviews belong to an
    encounter, so a screen that opens a review from this list needs it. The
    frontend fixture omitted it, which is why its review lifecycle had to file
    everything against one hardcoded encounter id.

    `result_status` and `reported_at` are null until a result exists — that is
    "ordered, not back yet", which is the state most of this list is in.
    `review_status` is null until a review is opened.
    """

    id: UUID
    order_type: str
    order_id: UUID
    order_number: str
    encounter_id: UUID
    patient_id: UUID
    patient_name: str
    uhid: str | None
    accession_number: str
    test_name: str
    modality: str | None
    priority: str
    status: str
    result_status: str | None
    reported_at: datetime | None
    review_status: str | None
    is_critical: bool = False
    #: Why radiology cancelled the scan; null for everything else.
    cancel_reason: str | None = None


class ResultWorklistCountsOut(BaseModel):
    """How many items each tab holds for the same search, over every page."""

    total: int
    unread: int
    critical: int


class ResultWorklistOut(BaseModel):
    items: list[ResultWorklistItemOut]
    counts: ResultWorklistCountsOut
