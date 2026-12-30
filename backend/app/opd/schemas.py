"""
backend/app/opd/schemas.py

Pydantic request/response models for the /visits endpoints.
Field names match DB columns exactly (schema doc §4.2 rule: JSON keys =
snake_case column names, no renaming layer).
"""
from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.common.given_reason import GivenReason, OptionalReason


#: The values of app.common.enums.VisitType; a test keeps the two in step.
VisitTypeCode = Literal[
    "opd", "ipd", "day_care", "emergency", "teleconsult", "direct_service"
]


class VisitCreate(BaseModel):
    patient_id: UUID

    #: Ignored. Both are taken from the authenticated user's token — see the
    #: router. Kept optional rather than removed so existing callers that still
    #: send them do not start failing validation; the router rejects a
    #: facility_id that disagrees with the caller's own.
    created_by: UUID | None = None
    facility_id: UUID | None = None

    department_id: UUID | None = None
    visit_type: VisitTypeCode
    #: Ignored; the server stamps the visit with its own clock. Accepted so
    #: existing callers that still send it keep validating.
    visit_date: datetime | None = None
    #: The desk it was registered at, from the hospital's own list of counters.
    reception_counter: str | None = Field(default=None, max_length=50)


class VisitTypeUpdate(BaseModel):
    """Reclassify a visit — OPD escalated to IPD, IPD corrected to day care.

    `reason` is required, not optional. Changing what kind of episode of care a
    patient is having affects the bill, the bed count and the discharge
    expectation, and "who changed this and why" is the first question asked
    when a ward census does not reconcile.
    """

    visit_type: VisitTypeCode
    reason: GivenReason = Field(..., min_length=3, max_length=500)


class VisitOut(BaseModel):
    id: UUID
    visit_number: str
    patient_id: UUID
    facility_id: UUID
    department_id: UUID | None
    visit_type: str
    status: str
    visit_date: datetime
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class VisitStatusUpdate(BaseModel):
    # The actor comes from the token. A required `updated_by` here forced every
    # client to invent a user id that the server then discarded.
    status: str = Field(
        ...,
        description=(
            "Target status: registered | in_consultation | completed | "
            "lwbs | cancelled"
        ),
    )
    reason: OptionalReason = Field(
        default=None,
        description="Required when moving to lwbs or cancelled.",
    )
