"""Pydantic schemas for appointments and service catalogue."""

from __future__ import annotations

import uuid
from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.common.given_reason import OptionalReason

#: 00:00-23:59. `\d{2}:\d{2}` let "25:00" through to a 500 in calc_end_time.
TIME_PATTERN = r"^([01]\d|2[0-3]):[0-5]\d$"

AppointmentStatus = Literal[
    "booked", "confirmed", "checked_in", "completed", "cancelled", "no_show", "rescheduled",
]


class AppointmentServiceCreate(BaseModel):
    name: str = Field(..., min_length=2, max_length=100)
    name_hi: str | None = Field(default=None, max_length=100)
    duration_minutes: int = Field(default=15, ge=5, le=240)
    department_id: uuid.UUID | None = None
    description: str | None = None


class AppointmentServiceUpdate(BaseModel):
    """Correct or retire a catalogue entry. Only the fields sent are changed;
    ``department_id: null`` moves the service to Any department."""

    name: str | None = Field(default=None, min_length=2, max_length=100)
    name_hi: str | None = Field(default=None, max_length=100)
    duration_minutes: int | None = Field(default=None, ge=5, le=240)
    department_id: uuid.UUID | None = None
    description: str | None = None
    is_active: bool | None = None


class AppointmentServiceOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    facility_id: uuid.UUID
    department_id: uuid.UUID | None = None
    #: Shown beside the name: two "OPD Consultation" rows are otherwise
    #: indistinguishable in the catalogue and the booking dropdown.
    department_name: str | None = None
    name: str
    name_hi: str | None = None
    duration_minutes: int
    is_active: bool
    description: str | None = None


class AppointmentCreate(BaseModel):
    patient_id: uuid.UUID
    department_id: uuid.UUID
    doctor_user_id: uuid.UUID | None = None
    service_id: uuid.UUID | None = None
    service_name: str = "Consultation"
    duration_minutes: int = Field(default=15, ge=5, le=240)
    appointment_date: date
    start_time: str = Field(..., pattern=TIME_PATTERN)
    is_walk_in: bool = False
    is_teleconsult: bool = False
    notes: str | None = None
    follow_up_from_visit_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def _walk_in_is_here(self) -> AppointmentCreate:
        if self.is_walk_in and self.is_teleconsult:
            raise ValueError("a walk-in patient is at the hospital, so the booking cannot also be a teleconsultation")
        return self


class AppointmentUpdate(BaseModel):
    appointment_date: date | None = None
    start_time: str | None = Field(None, pattern=TIME_PATTERN)
    duration_minutes: int | None = Field(None, ge=5, le=240)
    doctor_user_id: uuid.UUID | None = None
    status: AppointmentStatus | None = None
    cancellation_reason: OptionalReason = Field(None, max_length=500)
    notes: str | None = None


class AppointmentCheckInRequest(BaseModel):
    queue_id: uuid.UUID | None = None
    priority: str = "normal"


class AppointmentCheckInResult(BaseModel):
    appointment_id: uuid.UUID
    status: str
    visit_id: uuid.UUID
    visit_number: str
    token_id: uuid.UUID | None = None
    token_display: str | None = None
    #: "not_issued" means the visit exists and still needs a token from the
    #: queue desk; token_not_issued_reason says why (e.g. "no_open_queue").
    token_status: Literal["issued", "not_issued"] = "not_issued"
    token_not_issued_reason: str | None = None


class AppointmentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    facility_id: uuid.UUID
    patient_id: uuid.UUID
    department_id: uuid.UUID
    doctor_user_id: uuid.UUID | None
    service_id: uuid.UUID | None
    service_name: str
    duration_minutes: int
    appointment_date: date
    start_time: str
    end_time: str
    status: str
    is_walk_in: bool
    is_teleconsult: bool
    teleconsult_status: str | None
    notes: str | None
    follow_up_from_visit_id: uuid.UUID | None
    visit_id: uuid.UUID | None
    token_id: uuid.UUID | None
    cancellation_reason: str | None
    created_at: datetime
    patient_name: str | None = None
    patient_uhid: str | None = None
    doctor_name: str | None = None
    department_name: str | None = None
    department_name_hi: str | None = None
    token_display: str | None = None
    token_doctor_name: str | None = None
