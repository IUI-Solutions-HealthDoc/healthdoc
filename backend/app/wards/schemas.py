"""wards module schemas."""
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class WardRules(BaseModel):
    """Who a ward admits. Nothing set means anyone."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    min_age_years: int | None = Field(default=None, ge=0, le=120)
    max_age_years: int | None = Field(default=None, ge=0, le=120)
    allowed_sex: Literal["male", "female", "any"] | None = None

    @model_validator(mode="after")
    def _validate_age_bounds(self) -> "WardRules":
        if (
            self.min_age_years is not None
            and self.max_age_years is not None
            and self.min_age_years > self.max_age_years
        ):
            raise ValueError("min_age_years must be less than or equal to max_age_years")
        return self


class WardCreate(WardRules):
    name: str = Field(min_length=1, max_length=120)
    name_hi: str | None = Field(default=None, max_length=120)
    department_id: uuid.UUID | None = None
    ward_type: str | None = Field(default=None, max_length=50)

    @field_validator("name_hi", "ward_type")
    @classmethod
    def _empty_to_none(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value or None


class WardOut(BaseModel):
    id: uuid.UUID
    name: str
    name_hi: str | None = None
    department_id: uuid.UUID | None
    facility_id: uuid.UUID
    is_active: bool
    ward_type: str | None = None
    min_age_years: int | None = None
    max_age_years: int | None = None
    allowed_sex: str | None = None

    model_config = {"from_attributes": True}


class BedOccupantOut(BaseModel):
    admission_id: uuid.UUID
    patient_id: uuid.UUID
    patient_name: str | None
    uhid: str | None
    patient_age: int | None = None
    #: From the date of birth, None when only an age in years is on file.
    patient_age_days: int | None = None
    patient_sex: str | None = None
    admitted_at: datetime


class BedGridItemOut(BaseModel):
    bed_id: uuid.UUID
    bed_number: str
    status: str
    #: Set only when the bed belongs to another department than its ward.
    department_id: uuid.UUID | None = None
    department_name: str | None = None
    department_name_hi: str | None = None
    occupant: BedOccupantOut | None


class BedGridOut(BaseModel):
    ward_id: uuid.UUID
    items: list[BedGridItemOut]


class BedMismatchOut(BaseModel):
    """One disagreement between beds.status and the admissions table.

    admissions is authoritative; beds.status is a denormalised mirror kept in
    the same transaction. They can still drift — a crash between the two
    writes, or a manual UPDATE during support — and the ward only finds out
    when a nurse cannot admit into a bed that is visibly empty.
    """

    bed_id: uuid.UUID
    ward_id: uuid.UUID
    bed_status: str
    active_admission_id: uuid.UUID | None
    issue: str


class BedReconciliationOut(BaseModel):
    """Read-only: reports drift, never repairs it.

    Auto-correcting would mean guessing which side is wrong, and the wrong
    guess either marks an occupied bed free for a second admission or evicts a
    patient from the bed board. A human decides.
    """

    facility_id: uuid.UUID
    mismatch_count: int
    mismatches: list[BedMismatchOut]
