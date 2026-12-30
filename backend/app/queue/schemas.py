import uuid
from datetime import date, datetime
from decimal import Decimal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.common.enums import QueuePriority, Shift
from app.common.given_reason import GivenReason, OptionalReason


class QueueCreate(BaseModel):
    department_id: uuid.UUID
    doctor_user_id: uuid.UUID
    room_id: uuid.UUID | None = None
    display_label: str | None = Field(default=None, max_length=50)
    service_date: date


class QueueOut(BaseModel):
    id: uuid.UUID
    department_id: uuid.UUID
    doctor_user_id: uuid.UUID
    room_id: uuid.UUID | None
    display_label: str | None
    service_date: date
    is_open: bool

    model_config = ConfigDict(from_attributes=True)


class QueueTokenCreate(BaseModel):
    queue_id: uuid.UUID
    visit_id: uuid.UUID | None
    sequence: int
    token_display: str


class QueueTokenOut(BaseModel):
    id: uuid.UUID
    queue_id: uuid.UUID
    visit_id: uuid.UUID | None
    sequence: int
    token_display: str
    status: str
    priority: str
    created_at: datetime
    called_at: datetime | None = None
    completed_at: datetime | None = None

    model_config = ConfigDict(from_attributes=True)


class VisitWithoutTokenOut(BaseModel):
    visit_id: uuid.UUID
    visit_number: str
    patient_id: uuid.UUID
    patient_name: str
    uhid: str | None = None
    thid: str | None = None
    department_id: uuid.UUID | None = None
    department_name: str | None = None
    department_name_hi: str | None = None
    visit_type: str
    visit_date: datetime
    reception_counter: str | None = None

    model_config = ConfigDict(from_attributes=True)


class QueueTokenGenerateRequest(BaseModel):
    """visit_id is required — complete_by_visit_id() needs it to trigger
    automatic call-next."""
    queue_id: uuid.UUID
    visit_id: uuid.UUID
    priority: str = QueuePriority.NORMAL.value


class TokenPriorityElevate(BaseModel):
    priority: str
    reason: GivenReason


class QueueSummaryOut(BaseModel):
    """One selectable queue for the reception desk.

    Carries doctor_name, room_number and waiting_count because those are what a
    receptionist chooses on — a bare queue id is not a choice anyone can make.
    """

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    department_id: uuid.UUID
    doctor_user_id: uuid.UUID
    doctor_name: str | None
    room_id: uuid.UUID | None
    room_number: str | None
    display_label: str | None
    service_date: date
    is_open: bool
    waiting_count: int
    now_serving: str | None


class QueueOpeningOptionOut(BaseModel):
    """An available roster entry reception can turn into today's queue."""

    roster_id: uuid.UUID
    staff_user_id: uuid.UUID
    staff_name: str
    department_id: uuid.UUID
    department_name: str
    department_name_hi: str | None = None
    room_id: uuid.UUID | None
    room_number: str | None
    shift: str


class QueueOpeningOptionsOut(BaseModel):
    service_date: date
    items: list[QueueOpeningOptionOut]


class BookableProviderOut(BaseModel):
    staff_user_id: uuid.UUID
    staff_name: str
    department_id: uuid.UUID


class BookableProvidersOut(BaseModel):
    service_date: date
    items: list[BookableProviderOut]


class QueueTokenListItemOut(QueueTokenOut):
    doctor_name: str
    room_number: str | None
    patient_name: str | None
    patient_identifier: str | None
    #: The desk the visit was registered at, where the hospital uses counters.
    reception_counter: str | None = None

    model_config = ConfigDict(from_attributes=True)
 
 
class QueueTokenListOut(BaseModel):
    waiting_count: int
    now_serving: str | None
    items: list[QueueTokenListItemOut]


class DoctorWorklistItemOut(QueueTokenOut):
    patient_id: uuid.UUID
    full_name: str
    uhid: str
    age_years: int | None
    #: From the date of birth, None when only an age in years is on file.
    age_days: int | None = None
    sex: str
    provider_user_id: uuid.UUID
    provider_name: str
    department: str
    department_hi: str | None = None
    queue_is_open: bool = True


class DoctorWorklistOut(BaseModel):
    items: list[DoctorWorklistItemOut]
 
 
class CompleteAdvanceOut(BaseModel):
    completed_token: QueueTokenOut
    next_token: QueueTokenOut | None
    

class RosterCreate(BaseModel):
    staff_user_id: uuid.UUID
    department_id: uuid.UUID
    room_id: uuid.UUID | None = None
    shift: Shift
    roster_date: date
 
 
class RosterOut(BaseModel):
    id: uuid.UUID
    staff_user_id: uuid.UUID
    department_id: uuid.UUID
    room_id: uuid.UUID | None
    shift: str
    roster_date: date
    is_available: bool
 
    model_config = ConfigDict(from_attributes=True)


class RosterCandidateOut(BaseModel):
    """Minimum staff identity an HOD needs to build a department roster.

    Roles remain authoritative in Keycloak and are deliberately not copied into
    the application database.  This list therefore represents active staff in
    the HOD's department, not a guessed "doctor" list based on designation.
    """

    staff_user_id: uuid.UUID
    staff_name: str
    designation: str | None
 
 
class RosterRoomUpdate(BaseModel):
    #: null clears the room.
    room_id: uuid.UUID | None


class RosterAvailabilityUpdate(BaseModel):
    is_available: bool
    reason: OptionalReason = None


class HodDashboardWaitingPatient(BaseModel):
    """One patient still to be seen, so the head can move them or check a hand-over."""

    token_id: uuid.UUID
    token_display: str
    priority: str
    patient_name: str | None = None
    patient_identifier: str | None = None


class HodDashboardQueueSummary(BaseModel):
    queue_id: uuid.UUID
    doctor_user_id: uuid.UUID
    doctor_name: str | None
    room_id: uuid.UUID | None
    is_open: bool
    waiting_count: int
    now_serving: str | None
    completed_count: int = 0
    in_service_count: int = 0
    waiting: list[HodDashboardWaitingPatient] = Field(default_factory=list)


class HodDashboardRosterSummary(BaseModel):
    roster_id: uuid.UUID
    staff_user_id: uuid.UUID
    shift: str
    room_id: uuid.UUID | None
    is_available: bool
 
 
class HodDashboardOverviewOut(BaseModel):
    department_id: uuid.UUID
    date: date
    queues: list[HodDashboardQueueSummary]
    roster: list[HodDashboardRosterSummary]


class PendingLabOrderOut(BaseModel):
    lab_order_item_id: uuid.UUID
    accession_number: str
    patient_name: str
    patient_identifier: str | None = None
    test_name: str
    status: str
    estimated_minutes: int | None
    created_at: datetime
    elapsed_minutes: int = 0
    is_overdue: bool = False


class TokenReassign(BaseModel):
    target_queue_id: uuid.UUID


class QueueHandOver(BaseModel):
    """Cover for an absent doctor: the queue whose patients the covering doctor takes."""

    target_queue_id: uuid.UUID


class DepartmentWorkloadOut(BaseModel):
    department_id: uuid.UUID
    date: date
    total_waiting: int
    queues_open: int
    queues_closed: int
    completed_today: int


class EmergencyEscalationOut(BaseModel):
    token_id: uuid.UUID
    token_display: str
    status: str
    doctor_name: str | None
    created_at: datetime
 

class PendingApprovalItemOut(BaseModel):
    item_id: uuid.UUID
    item_name: str | None
    quantity_requested: Decimal
 
 
class PendingApprovalOut(BaseModel):
    indent_id: uuid.UUID
    department_id: uuid.UUID
    created_at: datetime
    items: list[PendingApprovalItemOut]


class StaleVisitCandidateOut(BaseModel):
    visit_id: uuid.UUID
    visit_number: str
    patient_id: uuid.UUID
    patient_name: str
    patient_uhid: str
    department_id: uuid.UUID | None = None
    department_name: str | None = None
    department_name_hi: str | None = None
    visit_date: datetime
    current_status: str
    live_token_id: uuid.UUID | None = None
    live_token_display: str | None = None
    live_token_status: str | None = None
    encounter_count: int = 0
    has_active_encounter: bool = False
    recommended_visit_action: str
    recommended_token_action: str | None = None


class StaleVisitsReportOut(BaseModel):
    total_stale_count: int
    cutoff_date: date
    candidates: list[StaleVisitCandidateOut]


class StaleVisitsReconcileRequest(BaseModel):
    """Either the reviewed `visit_ids` or `all: true`, never neither.

    An omitted list used to mean "every stale visit", so a client bug that
    dropped the field closed the whole backlog.
    """

    visit_ids: list[uuid.UUID] | None = Field(default=None, min_length=1, max_length=500)
    all: bool = False
    reason: str = Field(min_length=10, max_length=500)

    @field_validator("reason")
    @classmethod
    def _reason_has_content(cls, value: str) -> str:
        stripped = value.strip()
        if len(stripped) < 10:
            raise ValueError("reason must be at least 10 characters")
        return stripped

    @model_validator(mode="after")
    def _explicit_scope(self) -> "StaleVisitsReconcileRequest":
        if self.all and self.visit_ids is not None:
            raise ValueError("send either visit_ids or all=true, not both")
        if not self.all and self.visit_ids is None:
            raise ValueError("send the reviewed visit_ids, or all=true to reconcile every stale visit")
        return self


class StaleVisitsReconcileResult(BaseModel):
    reconciled_count: int
    skipped_count: int
    reconciled_visits: list[uuid.UUID]
    skipped_details: list[dict]

