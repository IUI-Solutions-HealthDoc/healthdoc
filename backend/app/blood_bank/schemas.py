"""Pydantic schemas for the blood_bank module (HD-29)."""
from __future__ import annotations

import uuid
from datetime import date, datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator

from app.common.enums import BloodComponentType, BloodGroup
from app.common.given_reason import OptionalReason
from app.patients.schemas import _validate_full_name

_RH = {"+": "pos", "POS": "pos", "POSITIVE": "pos", "-": "neg", "NEG": "neg", "NEGATIVE": "neg"}


def normalise_blood_group(value: str | None) -> str | None:
    """"O+", "o pos" and "o_pos" are the same group; the database stores o_pos.

    The donor and stock forms send "O+", which the CHECK refused, so every
    donor registration and every unit added to stock failed as a "conflict"
    (QA 17 Oct 2026).
    """
    if value is None:
        return None
    raw = value.strip().upper().replace(" ", "").replace("_", "")
    for suffix, rh in sorted(_RH.items(), key=lambda kv: -len(kv[0])):
        if raw.endswith(suffix) and raw[: -len(suffix)] in {"A", "B", "AB", "O"}:
            code = f"{raw[: -len(suffix)].lower()}_{rh}"
            if code in BloodGroup.values():
                return code
    raise ValueError("Choose a blood group: A+, A-, B+, B-, AB+, AB-, O+ or O-")


def _validate_not_future_ist(value: date | None) -> date | None:
    if value is not None and value > datetime.now(ZoneInfo("Asia/Kolkata")).date():
        raise ValueError("The last donation date cannot be in the future")
    return value


def _validate_indian_mobile(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    digits = value.strip().replace(" ", "").replace("-", "")
    if digits.startswith("+91"):
        digits = digits[3:]
    if not (len(digits) == 10 and digits.isdigit() and digits[0] in "6789"):
        raise ValueError("Enter a 10-digit mobile number starting with 6, 7, 8 or 9")
    return digits


class BloodDonorCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    patient_id: uuid.UUID | None = None
    full_name: str = Field(..., min_length=2, max_length=150)
    sex: str | None = None
    dob: date | None = None
    age_years: int | None = Field(default=None, ge=18, le=65)
    blood_group: str = Field(..., description="A+ | A- | B+ | B- | AB+ | AB- | O+ | O-")
    mobile: str | None = Field(default=None, max_length=20)
    email: str | None = Field(default=None, max_length=255)
    address: str | None = None
    weight_kg: float | None = Field(default=None, ge=30, le=200)
    hemoglobin_g_dl: float | None = Field(default=None, ge=5, le=25)
    last_donation_date: date | None = None
    remarks: str | None = None

    # The same rule as every other person in the hospital's register.
    _name = field_validator("full_name")(_validate_full_name)

    @field_validator("blood_group")
    @classmethod
    def _group(cls, value: str) -> str:
        return normalise_blood_group(value) or ""

    @field_validator("last_donation_date")
    @classmethod
    def _not_future(cls, value: date | None) -> date | None:
        return _validate_not_future_ist(value)

    @field_validator("mobile")
    @classmethod
    def _mobile_digits(cls, value: str | None) -> str | None:
        return _validate_indian_mobile(value)


class BloodDonorUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sex: str | None = None
    age_years: int | None = Field(default=None, ge=18, le=65)
    mobile: str | None = Field(default=None, max_length=20)
    email: str | None = Field(default=None, max_length=255)
    address: str | None = None
    weight_kg: float | None = Field(default=None, ge=30, le=200)
    hemoglobin_g_dl: float | None = Field(default=None, ge=5, le=25)
    last_donation_date: date | None = None
    remarks: str | None = None

    @field_validator("last_donation_date")
    @classmethod
    def _not_future(cls, value: date | None) -> date | None:
        return _validate_not_future_ist(value)

    @field_validator("mobile")
    @classmethod
    def _mobile_digits(cls, value: str | None) -> str | None:
        return _validate_indian_mobile(value)


class BloodDonorOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    patient_id: uuid.UUID | None
    full_name: str
    sex: str | None
    dob: date | None
    age_years: int | None
    blood_group: str
    mobile: str | None
    email: str | None
    weight_kg: float | None
    hemoglobin_g_dl: float | None
    last_donation_date: date | None
    next_eligible_date: date | None
    is_eligible: bool
    remarks: str | None
    created_at: datetime

    @computed_field
    @property
    def donor_number(self) -> str:
        return f"DON-{str(self.id)[:8].upper()}"


ComponentLiteral = Literal["whole_blood", "packed_rbc", "ffp", "platelets", "cryoprecipitate"]


class BloodUnitCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    donor_id: uuid.UUID
    bag_number: str = Field(..., min_length=3, max_length=30)
    blood_group: str
    volume_ml: int = Field(default=450, ge=15, le=1000)
    expiry_date: date
    screening_status: Literal["pending", "passed", "failed"] = "pending"
    component_type: ComponentLiteral = BloodComponentType.WHOLE_BLOOD.value
    screening_details: dict[str, Any] | None = None
    discard_reason: str | None = None

    @field_validator("blood_group")
    @classmethod
    def _group(cls, value: str) -> str:
        return normalise_blood_group(value) or ""


class BloodUnitUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    screening_status: Literal["pending", "passed", "failed"] | None = None
    screening_details: dict[str, Any] | None = None
    status: Literal["available", "quarantined", "reserved", "discarded", "expired"] | None = None
    discard_reason: OptionalReason = None
    expiry_date: date | None = None


class BloodComponentSplitItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bag_number: str = Field(..., min_length=3, max_length=30)
    component_type: Literal["packed_rbc", "ffp", "platelets", "cryoprecipitate"]
    volume_ml: int = Field(..., ge=15, le=600)
    expiry_date: date


class BloodComponentSplitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    components: list[BloodComponentSplitItem] = Field(..., min_length=1, max_length=4)


class BloodUnitOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    donor_id: uuid.UUID
    bag_number: str
    blood_group: str
    volume_ml: int
    collected_at: datetime | None
    expiry_date: date
    screening_status: str
    status: str
    component_type: str = BloodComponentType.WHOLE_BLOOD.value
    parent_unit_id: uuid.UUID | None = None
    screening_details: dict[str, Any] | None = None
    discard_reason: str | None = None
    issued_to_patient_id: uuid.UUID | None
    created_at: datetime


class BloodCrossmatchCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str | None = None
    patient_id: uuid.UUID
    unit_id: uuid.UUID
    compatibility_result: Literal["compatible", "incompatible", "conditional"]
    recipient_blood_group: str | None = None
    issue_directly: bool = False
    notes: str | None = None

    @field_validator("recipient_blood_group")
    @classmethod
    def _recipient_group(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return normalise_blood_group(value)


class BloodCrossmatchOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    request_id: str | None
    patient_id: uuid.UUID
    unit_id: uuid.UUID
    compatibility_result: str
    crossmatched_by: uuid.UUID
    crossmatched_at: datetime
    issued_at: datetime | None
    adverse_reactions: str | None
    notes: str | None
    created_at: datetime
    # Optional enriched fields populated on list/detail views
    patient_name: str | None = None
    patient_uhid: str | None = None
    bag_number: str | None = None
    blood_group: str | None = None
    component_type: str | None = None
    unit_status: str | None = None


class BloodIssueRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    crossmatch_id: uuid.UUID
    adverse_reactions: str | None = None
    notes: str | None = None


class BloodReactionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    adverse_reactions: str = Field(..., min_length=2, max_length=2000)
    severity: Literal["mild", "moderate", "severe", "life_threatening"] | None = None
    notes: str | None = None
