"""Pydantic schemas for longitudinal care programs and condition registries (HD-28)."""
from __future__ import annotations

import uuid
from datetime import date, datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.common.given_reason import GivenReason, OptionalClinicalText


class CareProgramOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    program_code: str
    program_name: str
    category: str
    description: str | None = None
    is_active: bool


class ProgramEnrolmentCreate(BaseModel):
    patient_id: uuid.UUID
    program_code: str = Field(..., description="Program code e.g. DIABETES_T2, HYPERTENSION, ANC_MATERNAL, CKD_RENAL")
    enrolment_date: date | None = None
    target_outcomes: dict[str, Any] | None = Field(
        default=None,
        description="Target clinical indicators e.g. {'target_hba1c': 7.0, 'target_systolic': 130, 'target_diastolic': 80}",
    )


class ProgramEnrolmentExitRequest(BaseModel):
    #: Today at the hospital when left out. The server's own clock may be on UTC.
    exit_date: date | None = None
    exit_reason: GivenReason = Field(..., min_length=1, description="Clinical reason for discharge or program exit.")


class ProgramEnrolmentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    facility_id: uuid.UUID
    patient_id: uuid.UUID
    patient_name: str | None = None
    patient_uhid: str | None = None
    program_code: str
    program_name: str
    enrolment_date: date
    status: str
    exit_date: date | None = None
    exit_reason: str | None = None
    target_outcomes: dict[str, Any] | None = None
    enrolled_by: uuid.UUID
    created_at: datetime


class ProgramVisitCreate(BaseModel):
    scheduled_date: date
    completed_date: date | None = None
    metrics: dict[str, Any] | None = Field(
        default=None,
        description="Clinical indicators recorded e.g. {'hba1c': 7.2, 'bp_systolic': 128, 'bp_diastolic': 82, 'weight_kg': 74.5}",
    )
    clinical_summary: OptionalClinicalText = None

    @field_validator("metrics")
    @classmethod
    def _validate_clinical_metrics(cls, metrics: dict[str, Any] | None) -> dict[str, Any] | None:
        if not metrics:
            return metrics

        def _parse_float(raw: Any, label: str) -> float:
            try:
                val = float(str(raw).strip())
            except (TypeError, ValueError) as exc:
                raise ValueError(f"{label} must be a valid number") from exc
            if val != val:  # NaN guard
                raise ValueError(f"{label} must be a valid number")
            return val

        if "hba1c" in metrics and str(metrics["hba1c"]).strip() != "":
            hba1c = _parse_float(metrics["hba1c"], "HbA1c")
            if not (2.0 <= hba1c <= 25.0):
                raise ValueError("HbA1c must be between 2% and 25%")

        bp_sys: float | None = None
        bp_dia: float | None = None
        if "bp" in metrics and str(metrics["bp"]).strip() != "":
            raw_bp = str(metrics["bp"]).strip()
            parts = raw_bp.split("/")
            if len(parts) != 2:
                raise ValueError("Blood pressure must be in systolic/diastolic format (e.g. 120/80)")
            bp_sys = _parse_float(parts[0], "BP systolic")
            bp_dia = _parse_float(parts[1], "BP diastolic")
        if "bp_systolic" in metrics and str(metrics["bp_systolic"]).strip() != "":
            bp_sys = _parse_float(metrics["bp_systolic"], "BP systolic")
        if "bp_diastolic" in metrics and str(metrics["bp_diastolic"]).strip() != "":
            bp_dia = _parse_float(metrics["bp_diastolic"], "BP diastolic")
        if bp_sys is not None and not (40.0 <= bp_sys <= 300.0):
            raise ValueError("BP systolic must be between 40 and 300 mmHg")
        if bp_dia is not None and not (20.0 <= bp_dia <= 200.0):
            raise ValueError("BP diastolic must be between 20 and 200 mmHg")
        if bp_sys is not None and bp_dia is not None and bp_sys <= bp_dia:
            raise ValueError("BP systolic must be greater than BP diastolic")

        if "weight_kg" in metrics and str(metrics["weight_kg"]).strip() != "":
            weight = _parse_float(metrics["weight_kg"], "Weight")
            if not (0.5 <= weight <= 500.0):
                raise ValueError("Weight must be between 0.5 and 500 kg")

        if "egfr" in metrics and str(metrics["egfr"]).strip() != "":
            egfr = _parse_float(metrics["egfr"], "eGFR")
            if not (0.0 <= egfr <= 250.0):
                raise ValueError("eGFR must be between 0 and 250 mL/min")

        if "bmi" in metrics and str(metrics["bmi"]).strip() != "":
            bmi = _parse_float(metrics["bmi"], "BMI")
            if not (5.0 <= bmi <= 120.0):
                raise ValueError("BMI must be between 5 and 120")

        return metrics


class ProgramVisitOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    enrolment_id: uuid.UUID
    scheduled_date: date
    completed_date: date | None = None
    status: str
    metrics: dict[str, Any] | None = None
    clinical_summary: str | None = None
    conducted_by: uuid.UUID | None = None
    conducted_by_name: str | None = None
    created_at: datetime


class ProgramTimelineOut(BaseModel):
    enrolment: ProgramEnrolmentOut
    visits: list[ProgramVisitOut]
