"""Queue operations — create queue, token generation, automatic call-next,
priority elevation, listing.

Call-next is automatic: a prescription/order created for a visit is the
"consultation over" signal; complete_by_visit_id() is the trigger point.
Admin has manual overrides for edge cases only.
"""
import uuid
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import and_, case, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.common.business_date import get_business_date
from app.common.config import get_settings
from app.common.enums import OrderStatus, QueuePriority, QueueTokenStatus, Sex, VisitType
from app.common.redis import department_channel, queue_channel
from app.departments.models import Department, Room
from app.inventory.models import InventoryItem
from app.notifications.models import NotificationHistory
from app.opd.models import Visit
from app.opd.service import OPEN_VISIT_STATUSES
from app.pathology.models import LabOrderItem
from app.patients.models import Patient
from app.pharmacy.models import Indent, IndentItem
from app.queue.models import Queue, QueueCounter, QueueToken, QueueTokenPriorityChange, Roster
from app.users import directory
from app.users.models import Facility, User

PRIORITY_RANK = {
    QueuePriority.EMERGENCY.value: 0,
    QueuePriority.DOCTOR_RECALL.value: 1,
    QueuePriority.ADMIN_OVERRIDE.value: 2,
    QueuePriority.SENIOR_CITIZEN.value: 3,
    QueuePriority.PREGNANT.value: 4,
    QueuePriority.FOLLOW_UP_RECALL.value: 5,
    QueuePriority.NORMAL.value: 6,
}

TIER_ALLOWED_ROLES: dict[str, set[str]] = {
    QueuePriority.SENIOR_CITIZEN.value: {"receptionist"},
    QueuePriority.PREGNANT.value: {"receptionist"},
    QueuePriority.FOLLOW_UP_RECALL.value: {"receptionist", "doctor"},
    QueuePriority.DOCTOR_RECALL.value: {"doctor"},
    QueuePriority.EMERGENCY.value: {"emergency", "doctor", "hod"},
    QueuePriority.ADMIN_OVERRIDE.value: {"hod"},
}


def require_initial_priority_allowed(priority: str, caller_roles: list[str]) -> None:
    """Apply the same role boundary when a token is issued as when it is changed.

    Without this check, a receptionist correctly blocked from PATCHing a token
    to emergency could simply POST the token as emergency in the first place.
    """
    if priority not in PRIORITY_RANK:
        raise HTTPException(422, f"Invalid priority '{priority}'")
    if priority == QueuePriority.NORMAL.value:
        return
    allowed_roles = TIER_ALLOWED_ROLES.get(priority, set())
    if not allowed_roles & set(caller_roles):
        raise HTTPException(403, f"Your role cannot issue priority '{priority}'")

CALLABLE_STATUSES = (QueueTokenStatus.WAITING.value, QueueTokenStatus.RECALLED.value)

#: Token states that a patient can still be called from or is being seen in.
#: The complement of the terminal set in uq_queue_tokens_one_live_per_visit.
LIVE_TOKEN_STATUSES = (
    QueueTokenStatus.WAITING.value,
    QueueTokenStatus.CALLED.value,
    QueueTokenStatus.IN_SERVICE.value,
    QueueTokenStatus.RECALLED.value,
    QueueTokenStatus.SKIPPED.value,
)

TOKEN_ELIGIBLE_VISIT_STATUSES = OPEN_VISIT_STATUSES

_NOT_FOUND = HTTPException(404, "Queue not found")


def _patient_age(dob: date | None, age_years: int | None, today: date) -> int | None:
    if age_years is not None:
        return age_years
    if dob is None:
        # Unknown, not 0: "0 yrs" is a newborn, and age drives dosing (QA 10 Oct 2026).
        return None
    return today.year - dob.year - ((today.month, today.day) < (dob.month, dob.day))


def _patient_age_days(dob: date | None, today: date) -> int | None:
    """Only from a date of birth. In years, a day-old baby and an eleven-month
    old are both 0, and their normal pulse and blood pressure differ."""
    return (today - dob).days if dob is not None else None


async def get_doctor_worklist(
    db: AsyncSession,
    caller_user_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    token_id: uuid.UUID | None = None,
) -> list[dict]:
    """Return queue tokens joined to the minimum patient/visit context needed by OPD.

    A doctor only sees queues assigned to their own app user. Admins may inspect
    the facility worklist, but no caller can cross the facility boundary.
    """
    doctor = User.__table__.alias("queue_doctor")
    query = (
        select(
            QueueToken,
            Visit.patient_id,
            Patient.full_name,
            Patient.uhid,
            Patient.thid,
            Patient.age_years,
            Patient.dob,
            Patient.sex,
            Queue.doctor_user_id,
            doctor.c.full_name.label("provider_name"),
            Department.name.label("department_name"),
            Department.name_hi.label("department_name_hi"),
            Queue.is_open,
        )
        .join(Queue, Queue.id == QueueToken.queue_id)
        .join(Visit, Visit.id == QueueToken.visit_id)
        .join(Patient, Patient.id == Visit.patient_id)
        .join(doctor, doctor.c.id == Queue.doctor_user_id)
        .join(Department, Department.id == Queue.department_id)
        .where(Queue.facility_id == caller_facility_id)
        .order_by(QueueToken.priority_rank, QueueToken.created_at)
    )
    if "admin" not in caller_roles:
        query = query.where(Queue.doctor_user_id == caller_user_id)
    if token_id is not None:
        query = query.where(QueueToken.id == token_id)
    else:
        # "Today's worklist" was every token this doctor had ever been issued.
        # Queues are opened per service_date, so yesterday's unfinished tokens
        # kept appearing, and the Waiting / In Service counters — computed in
        # the browser over exactly these rows — counted patients who had gone
        # home days earlier. The list grows without bound otherwise.
        #
        # Deliberately NOT applied to the single-token lookup above: that one
        # is addressed by id and already scoped to this doctor and facility,
        # and a consultation open across the business-day boundary must not
        # stop loading halfway through.
        query = query.where(
            Queue.service_date == await get_business_date(db, caller_facility_id)
        )

    rows = (await db.execute(query)).all()
    today = await get_business_date(db, caller_facility_id)
    return [
        {
            "id": token.id,
            "queue_id": token.queue_id,
            "visit_id": token.visit_id,
            "sequence": token.sequence,
            "token_display": token.token_display,
            "status": token.status,
            "priority": token.priority,
            "created_at": token.created_at,
            "called_at": token.called_at,
            "completed_at": token.completed_at,
            "patient_id": patient_id,
            "full_name": full_name,
            "uhid": uhid or thid or "—",
            "age_years": _patient_age(dob, age_years, today),
            "age_days": _patient_age_days(dob, today),
            "sex": sex,
            "provider_user_id": doctor_user_id,
            "provider_name": provider_name,
            "department": department_name,
            "department_hi": department_name_hi,
            "queue_is_open": queue_is_open,
        }
        for (
            token,
            patient_id,
            full_name,
            uhid,
            thid,
            age_years,
            dob,
            sex,
            doctor_user_id,
            provider_name,
            department_name,
            department_name_hi,
            queue_is_open,
        ) in rows
    ]


# ---------------- CALLER CONTEXT RESOLUTION ----------------
# resolve_caller_facility_id() lived here and did exactly what CurrentDbUser
# now does ΓÇö one extra users lookup per request to get facility_id from a
# keycloak_sub. The routers take CurrentDbUser directly instead.
#
# resolve_caller_full_context serves elevate_priority alone, which is given a
# Keycloak subject. The routes read all three values from CurrentDbUser.

async def resolve_caller_full_context(
    db: AsyncSession, keycloak_sub: str
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID | None]:
    row = await db.execute(
        select(User.id, User.facility_id, User.department_id).where(User.keycloak_sub == keycloak_sub)
    )
    result = row.one_or_none()
    if result is None:
        raise HTTPException(403, "No matching user profile for this account")
    return result[0], result[1], result[2]


# ---------------- FACILITY-SCOPED FETCH ----------------
async def _get_scoped_queue(
    db: AsyncSession, queue_id: uuid.UUID, caller_facility_id: uuid.UUID, for_update: bool = False
) -> Queue:
    q = select(Queue).where(Queue.id == queue_id)
    if for_update:
        q = q.with_for_update()
    queue = (await db.execute(q)).scalar_one_or_none()
    if queue is None or queue.facility_id != caller_facility_id:
        raise _NOT_FOUND
    return queue

async def _get_scoped_token(
    db: AsyncSession, token_id: uuid.UUID, caller_facility_id: uuid.UUID, for_update: bool = False
) -> tuple[QueueToken, Queue]:
    q = select(QueueToken).where(QueueToken.id == token_id)
    if for_update:
        q = q.with_for_update()
    token = (await db.execute(q)).scalar_one_or_none()
    if token is None:
        raise HTTPException(404, "Token not found")
 
    queue = (
        await db.execute(select(Queue).where(Queue.id == token.queue_id).with_for_update())
    ).scalar_one_or_none()
    if queue is None or queue.facility_id != caller_facility_id:
        raise HTTPException(404, "Token not found")
    return token, queue


# ---------------- CREATE QUEUE ----------------
async def create_queue(
    db: AsyncSession,
    department_id: uuid.UUID,
    doctor_user_id: uuid.UUID,
    room_id: uuid.UUID | None,
    display_label: str | None,
    service_date: date,
    caller_facility_id: uuid.UUID,
) -> Queue:
    department = await db.get(Department, department_id)
    if department is None:
        raise HTTPException(404, "Department not found")
    if department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")

    # A queue opened for another day is invisible to today's desk and still
    # takes that day's unique slot, so only the facility's business day is open.
    business_date = await get_business_date(db, caller_facility_id)
    if service_date != business_date:
        raise HTTPException(
            422,
            detail={
                "code": "queue_date_not_today",
                "message": "A queue can only be opened for today",
            },
        )

    doctor = await db.get(User, doctor_user_id)
    if (
        doctor is None
        or doctor.facility_id != caller_facility_id
        or not doctor.is_active
    ):
        raise HTTPException(404, "Doctor not found")
    if doctor.keycloak_sub not in await directory.doctor_subs():
        raise HTTPException(
            422,
            detail={
                "code": "not_a_doctor",
                "message": "Only a doctor can have an OPD queue; this person is rostered in another role",
            },
        )

    # Roles live in Keycloak, not in `users`, so the HOD-approved roster is the
    # server-side evidence that this person consults in this department today.
    # Without it any staff id at the facility could be given a clinic.
    rostered = (
        await db.execute(
            select(Roster.id, Roster.room_id)
            .where(
                Roster.staff_user_id == doctor_user_id,
                Roster.department_id == department_id,
                Roster.roster_date == service_date,
                Roster.is_available.is_(True),
            )
            .order_by(Roster.room_id.is_(None).asc())
            .limit(1)
        )
    ).first()
    if rostered is None:
        raise HTTPException(
            422,
            detail={
                "code": "doctor_not_rostered",
                "message": "This doctor is not rostered in this department today",
            },
        )

    if room_id is None and rostered.room_id is not None:
        rostered_room = await db.get(Room, rostered.room_id)
        if rostered_room is not None and rostered_room.department_id == department_id and rostered_room.is_active:
            room_id = rostered_room.id
    elif room_id is not None:
        room = await db.get(Room, room_id)
        if room is None or room.department_id != department_id or not room.is_active:
            raise HTTPException(422, "Select an active room in this department")

    queue_exists = HTTPException(
        409,
        detail={
            "code": "queue_exists",
            "message": "A queue is already open for this doctor in this department today",
        },
    )
    existing = (
        await db.execute(
            select(Queue.id).where(
                Queue.department_id == department_id,
                Queue.doctor_user_id == doctor_user_id,
                Queue.service_date == service_date,
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise queue_exists

    queue = Queue(
        id=uuid.uuid4(),
        facility_id=department.facility_id,
        department_id=department_id,
        doctor_user_id=doctor_user_id,
        room_id=room_id,
        display_label=display_label,
        service_date=service_date,
    )
    # Two desks opening the same clinic both pass the read above; the unique
    # index decides, and the savepoint keeps the loser's transaction usable.
    try:
        async with db.begin_nested():
            db.add(queue)
            await db.flush()
    except IntegrityError:
        raise queue_exists from None
    await db.refresh(queue)
    return queue


async def list_bookable_providers(
    db: AsyncSession,
    caller_facility_id: uuid.UUID,
    service_date: date,
    department_id: uuid.UUID | None = None,
) -> list[dict]:
    """Staff rostered and available on a date, whether or not a queue is open.

    Appointments are booked for future days, so the picker cannot come from
    queue opening options: those cover one day and drop every doctor whose
    queue is already open, which is exactly the doctor a patient asks for.
    """
    doctors = await directory.doctor_subs()
    stmt = (
        select(Roster.staff_user_id, User.full_name, Roster.department_id, User.keycloak_sub)
        .join(User, User.id == Roster.staff_user_id)
        .join(Department, Department.id == Roster.department_id)
        .where(
            Department.facility_id == caller_facility_id,
            User.facility_id == caller_facility_id,
            Roster.roster_date == service_date,
            Roster.is_available.is_(True),
            User.is_active.is_(True),
        )
        .distinct()
        .order_by(User.full_name, Roster.staff_user_id, Roster.department_id)
    )
    if department_id is not None:
        stmt = stmt.where(Roster.department_id == department_id)
    rows = (await db.execute(stmt)).all()
    # Nurses, pharmacists and technicians are rostered too; only doctors take
    # appointments (QA 15 Dec 2026). Roles live in Keycloak, not in `users`.
    return [
        {"staff_user_id": staff_user_id, "staff_name": staff_name, "department_id": dept_id}
        for staff_user_id, staff_name, dept_id, sub in rows
        if sub in doctors
    ]


async def list_queue_opening_options(
    db: AsyncSession,
    caller_facility_id: uuid.UUID,
    service_date: date,
) -> list[dict]:
    """Available roster rows that do not already have a queue that day.

    Reception cannot list `/users` (correctly: it is an admin endpoint), and a
    UUID-only roster is not a usable doctor picker. This join exposes only the
    names and locations required to open a queue, scoped to the caller's
    facility and today's available roster.
    """
    doctors = await directory.doctor_subs()
    rows = (
        await db.execute(
            select(
                Roster.id,
                Roster.staff_user_id,
                User.full_name,
                Roster.department_id,
                Department.name,
                Department.name_hi,
                Roster.room_id,
                Room.room_number,
                Roster.shift,
                User.keycloak_sub,
            )
            .join(User, User.id == Roster.staff_user_id)
            .join(Department, Department.id == Roster.department_id)
            .outerjoin(Room, Room.id == Roster.room_id)
            .outerjoin(
                Queue,
                and_(
                    Queue.doctor_user_id == Roster.staff_user_id,
                    Queue.department_id == Roster.department_id,
                    Queue.service_date == Roster.roster_date,
                ),
            )
            .where(
                Department.facility_id == caller_facility_id,
                Roster.roster_date == service_date,
                Roster.is_available.is_(True),
                User.is_active.is_(True),
                Queue.id.is_(None),
            )
            .order_by(Department.name, User.full_name, Roster.shift)
        )
    ).all()
    return [
        {
            "roster_id": roster_id,
            "staff_user_id": staff_user_id,
            "staff_name": staff_name,
            "department_id": department_id,
            "department_name": department_name,
            "department_name_hi": department_name_hi,
            "room_id": room_id,
            "room_number": room_number,
            "shift": shift,
        }
        for (
            roster_id,
            staff_user_id,
            staff_name,
            department_id,
            department_name,
            department_name_hi,
            room_id,
            room_number,
            shift,
            sub,
        ) in rows
        # An OPD queue is a doctor's clinic. Nurses and technicians on the
        # roster are not openable queues (QA 15 Dec 2026).
        if sub in doctors
    ]


async def _allocate_token_number(db: AsyncSession, department_id: uuid.UUID, business_date: date) -> int:
    """Allocate the next token number for a department on a business date.

    One statement, no read-then-write. SELECT ... FOR UPDATE cannot lock a row
    that does not exist, so the first allocation of each day was a genuine race
    — and the IntegrityError fallback called db.rollback(), which ends the
    *caller's* transaction, not just the failed INSERT. create_token() calls
    this holding a lock on the queue row, so the observable failure was: two
    patients take the first token of the day at the same moment, one request
    500s, and that request's earlier work is discarded.

    Same pattern as app/common/accession.py and billing's
    _allocate_billing_number. Not gapless, and not required to be — a token
    number is a display label, not a financial document.
    """
    upsert = (
        pg_insert(QueueCounter.__table__)
        .values(department_id=department_id, counter_date=business_date, last_value=1)
        .on_conflict_do_update(
            constraint="uq_queue_counter_department_date",
            set_={"last_value": QueueCounter.__table__.c.last_value + 1},
        )
        .returning(QueueCounter.__table__.c.last_value)
    )
    return (await db.execute(upsert)).scalar_one()


async def _business_day_bounds(
    db: AsyncSession, facility_id: uuid.UUID
) -> tuple[datetime, datetime]:
    """[start, end) of the facility's business day as aware datetimes."""
    business_date = await get_business_date(db, facility_id)
    timezone_name = await db.scalar(
        select(Facility.timezone).where(Facility.id == facility_id)
    )
    if timezone_name is None:
        raise HTTPException(404, "Facility not found")
    start = datetime.combine(business_date, time.min, tzinfo=ZoneInfo(timezone_name))
    return start, start + timedelta(days=1)


async def list_visits_without_tokens(
    db: AsyncSession,
    caller_facility_id: uuid.UUID,
    limit: int = 50,
) -> list[dict]:
    """Find registered outpatient/teleconsult visits for today that do not have an active queue token.

    Allows the desk to recover from a queue/roster failure or attach a token later
    without raising duplicate registration invoices or visits.

    Limited to the facility's business day: tokens can only be issued into
    today's queues, so an older visit belongs to stale-visit reconciliation.
    """
    day_start, day_end = await _business_day_bounds(db, caller_facility_id)
    stmt = (
        select(
            Visit.id.label("visit_id"),
            Visit.visit_number,
            Visit.patient_id,
            Patient.full_name.label("patient_name"),
            Patient.uhid,
            Patient.thid,
            Visit.department_id,
            Department.name.label("department_name"),
            Department.name_hi.label("department_name_hi"),
            Visit.visit_type,
            Visit.visit_date,
            Visit.reception_counter,
        )
        .join(Patient, Patient.id == Visit.patient_id)
        .outerjoin(Department, Department.id == Visit.department_id)
        .outerjoin(
            QueueToken,
            and_(
                QueueToken.visit_id == Visit.id,
                QueueToken.status != QueueTokenStatus.CANCELLED.value,
            ),
        )
        .where(
            Visit.facility_id == caller_facility_id,
            Visit.visit_type.in_(VisitType.token_issuing()),
            Visit.status == "registered",
            Visit.visit_date >= day_start,
            Visit.visit_date < day_end,
            QueueToken.id.is_(None),
        )
        .order_by(Visit.visit_date.desc())
        .limit(limit)
    )
    rows = (await db.execute(stmt)).mappings().all()
    return [dict(row) for row in rows]


SENIOR_CITIZEN_AGE = 60


async def _refuse_unfitting_priority(
    db: AsyncSession, *, visit_id: uuid.UUID, priority: str, today: date
) -> None:
    """Pregnancy priority is not for a male patient, nor senior-citizen priority under 60.

    The desk could pick either for anyone, and the patient then went ahead of
    those who were really entitled to it (30 Dec 2026).
    """
    if priority not in (QueuePriority.PREGNANT.value, QueuePriority.SENIOR_CITIZEN.value):
        return
    patient = (
        await db.execute(select(Patient).join(Visit, Visit.patient_id == Patient.id).where(Visit.id == visit_id))
    ).scalar_one_or_none()
    if patient is None:
        return
    if priority == QueuePriority.PREGNANT.value and patient.sex == Sex.MALE.value:
        raise HTTPException(
            422,
            detail={
                "code": "priority_not_for_patient",
                "message": "This patient is registered as male, so pregnancy priority does not apply.",
            },
        )
    if priority == QueuePriority.SENIOR_CITIZEN.value:
        dob = patient.dob
        age = (
            today.year - dob.year - ((today.month, today.day) < (dob.month, dob.day))
            if dob is not None
            else patient.age_years
        )
        if age is not None and age < SENIOR_CITIZEN_AGE:
            raise HTTPException(
                422,
                detail={
                    "code": "priority_not_for_patient",
                    "message": f"This patient is {age}. Senior-citizen priority is for patients aged {SENIOR_CITIZEN_AGE} or over.",
                },
            )


# ---------------- CREATE TOKEN ----------------
async def create_token(
    db: AsyncSession,
    queue_id: uuid.UUID,
    visit_id: uuid.UUID,
    priority: str,
    caller_facility_id: uuid.UUID,
) -> QueueToken:
    if visit_id is None:
        raise HTTPException(422, "visit_id is required to create a queue token")

    # The visit was previously never loaded here, so this endpoint could not
    # tell an outpatient from an admission, and never checked whose visit it
    # was. 404 rather than 403 for another facility's row — a 403 confirms the
    # row exists (see the convention note in CLAUDE.md).
    #
    # The visit row is locked so two desks issuing for the same visit serialise
    # here and the second sees the first one's live token.
    visit = (
        await db.execute(select(Visit).where(Visit.id == visit_id).with_for_update())
    ).scalar_one_or_none()
    if visit is None or visit.facility_id != caller_facility_id:
        raise HTTPException(404, "Visit not found")
    if visit.visit_type not in VisitType.token_issuing():
        raise HTTPException(
            422,
            f"A {visit.visit_type} visit does not take an OPD counter token. "
            "Only outpatients wait for a consulting room to call a number.",
        )
    if visit.status not in TOKEN_ELIGIBLE_VISIT_STATUSES:
        raise HTTPException(
            409,
            detail={
                "code": "visit_not_open",
                "message": f"A {visit.status} visit cannot be given a queue token",
            },
        )

    queue = await _get_scoped_queue(db, queue_id, caller_facility_id, for_update=True)
    if not queue.is_open:
        raise HTTPException(409, "This queue is paused. The head of department can resume it from the department dashboard.")
    if priority not in PRIORITY_RANK:
        raise HTTPException(422, f"Invalid priority '{priority}'")

    business_date = await get_business_date(db, queue.facility_id)
    if queue.service_date != business_date:
        raise HTTPException(
            409,
            detail={
                "code": "queue_not_today",
                "message": "This queue belongs to another day; choose one of today's queues",
            },
        )
    if visit.department_id is not None and visit.department_id != queue.department_id:
        raise HTTPException(
            422,
            detail={
                "code": "department_mismatch",
                "message": "The visit is registered to a different department than this queue",
            },
        )
    await _refuse_unfitting_priority(db, visit_id=visit.id, priority=priority, today=business_date)

    live_token_exists = HTTPException(
        409,
        detail={
            "code": "live_token_exists",
            "message": "This visit already has a live queue token",
        },
    )
    existing_live = (
        await db.execute(
            select(QueueToken.id).where(
                QueueToken.visit_id == visit_id,
                QueueToken.status.in_(LIVE_TOKEN_STATUSES),
            )
        )
    ).first()
    if existing_live is not None:
        raise live_token_exists

    department = await db.get(Department, queue.department_id)
    if department is None:
        raise HTTPException(404, "Department not found")

    # MAX(sequence)+1 is safe HERE, and only here, because _get_scoped_queue
    # above took the parent `queues` row with FOR UPDATE. Two concurrent
    # create_token calls for the same queue serialise on that lock, so the
    # second reads MAX only after the first has committed its token — and
    # `sequence` is unique per queue_id, which is exactly the granularity the
    # queue-row lock gives us.
    #
    # Do NOT copy this pattern anywhere the parent row isn't already locked.
    # The display counter below is the general case: queue_counters exists
    # because token_display is per (department, day) and no single row lock
    # covers it.
    next_seq_expr = func.coalesce(func.max(QueueToken.sequence), 0) + 1  # pr-check: ignore
    next_seq = (
        await db.execute(select(next_seq_expr).where(QueueToken.queue_id == queue_id))
    ).scalar_one()

    token_number = await _allocate_token_number(db, queue.department_id, business_date)

    token = QueueToken(
        id=uuid.uuid4(),
        facility_id=queue.facility_id,
        queue_id=queue_id,
        visit_id=visit_id,
        sequence=next_seq,
        token_display=f"{department.code}-{token_number:03d}",
        initial_priority=priority,
        status=QueueTokenStatus.WAITING.value,
        priority=priority,
        priority_rank=PRIORITY_RANK[priority],
    )
    try:
        async with db.begin_nested():
            db.add(token)
            await db.flush()
    except IntegrityError:
        # uq_queue_tokens_one_live_per_visit: a live token committed by another
        # desk that the read above could not yet see.
        raise live_token_exists from None
    if visit.department_id is None:
        # The desk opens the visit without a department and then picks the
        # doctor's queue, so every visit registered that way showed "—" as its
        # department to the control room and dropped out of department figures
        # (QA Dec 2026). The queue the patient joined is the department seen.
        visit.department_id = queue.department_id
        await db.flush()
    await db.refresh(token)
    return token


# ---------------- STUCK-TOKEN SAFETY NET ----------------
async def _find_unresolved_called_token(db: AsyncSession, queue_id: uuid.UUID) -> QueueToken | None:
    return (
        await db.execute(
            select(QueueToken).where(
                QueueToken.queue_id == queue_id,
                QueueToken.status == QueueTokenStatus.CALLED.value,
            ).limit(1)
        )
    ).scalar_one_or_none()


# ---------------- ADVANCE QUEUE (shared by manual + automatic paths) ----------------
async def _advance_queue(db: AsyncSession, queue: Queue) -> tuple[QueueToken | None, dict | None]:
    # Assumes `queue` is already locked by the caller. Returns None if
    # closed/empty/stuck -- can run inside another module's transaction
    # and must never raise there."""
    if not queue.is_open:
        return None, None
    if await _find_unresolved_called_token(db, queue.id) is not None:
        return None, None

    candidates = (
        (
            await db.execute(
                select(QueueToken).where(
                    QueueToken.queue_id == queue.id,
                    QueueToken.status.in_(CALLABLE_STATUSES),
                )
            )
        )
        .scalars()
        .all()
    )
    if not candidates:
        return None, None

    candidates.sort(key=lambda t: (t.priority_rank, t.created_at, t.sequence))
    next_token = candidates[0]

    next_token.status = QueueTokenStatus.CALLED.value
    next_token.called_at = datetime.now(UTC)
    queue.now_serving_token_id = next_token.id

    await db.flush()
    await db.refresh(next_token)

    doctor = await db.get(User, queue.doctor_user_id)
    room = await db.get(Room, queue.room_id) if queue.room_id else None

    payload = {
        "department_id": str(queue.department_id),
        "queue_id": str(queue.id),
        "doctor_name": doctor.full_name if doctor else None,
        "room_number": room.room_number if room else None,
        "token_display": next_token.token_display,
        "now_serving": next_token.token_display,
    }

    db.add(NotificationHistory(
        id=uuid.uuid4(),
        event_type="token_called",
        payload=payload,
        department_id=queue.department_id,
        # The queue's facility, not the caller's — an admin acting across
        # facilities must not file this row under their own.
        facility_id=queue.facility_id,
    ))
    await db.flush()

    pending_event = {
        "channel": queue_channel(queue.department_id),
        "event_type": "token_called",
        "payload": payload,
    }
    return next_token, pending_event


# ---------------- PUBLIC DISPLAY: CURRENT STATE ----------------
async def display_snapshot(db: AsyncSession, department_id: uuid.UUID) -> list[dict]:
    """What each of today's open counters in a department is serving now.

    The wall screen only heard calls made after it connected, so a TV that was
    rebooted stayed blank until the next patient was called (QA Dec 2026).
    Same PII-free fields as the token_called event (_advance_queue): token,
    doctor and room, never a patient detail. Unauthenticated by design, like
    the stream; an unknown department simply returns nothing.
    """
    department = await db.get(Department, department_id)
    if department is None:
        return []
    business_date = await get_business_date(db, department.facility_id)
    open_queues = (
        await db.execute(
            select(Queue, User.full_name, Room.room_number)
            .outerjoin(User, User.id == Queue.doctor_user_id)
            .outerjoin(Room, Room.id == Queue.room_id)
            .where(
                Queue.department_id == department_id,
                Queue.service_date == business_date,
                Queue.is_open.is_(True),
            )
        )
    ).all()
    if not open_queues:
        return []

    queue_ids = [q.id for q, _doc, _rm in open_queues]
    active_tokens = (
        await db.execute(
            select(QueueToken).where(
                QueueToken.queue_id.in_(queue_ids),
                QueueToken.status.in_(
                    (QueueTokenStatus.CALLED.value, QueueTokenStatus.IN_SERVICE.value)
                ),
            )
        )
    ).scalars().all()
    tokens_by_id = {t.id: t for t in active_tokens}
    latest_by_queue: dict[uuid.UUID, QueueToken] = {}
    for t in active_tokens:
        prev = latest_by_queue.get(t.queue_id)
        stamp = t.called_at or t.created_at
        if prev is None or stamp > (prev.called_at or prev.created_at):
            latest_by_queue[t.queue_id] = t

    items: list[tuple[datetime | None, dict]] = []
    for queue, doctor_name, room_number in open_queues:
        token = (
            tokens_by_id.get(queue.now_serving_token_id)
            if queue.now_serving_token_id
            else None
        )
        if token is None:
            token = latest_by_queue.get(queue.id)
        if token is None:
            continue
        items.append((
            token.called_at,
            {
                "department_id": str(queue.department_id),
                "queue_id": str(queue.id),
                "doctor_name": doctor_name,
                "room_number": room_number,
                "token_display": token.token_display,
                "now_serving": token.token_display,
                "called_at": token.called_at.isoformat() if token.called_at else None,
            },
        ))
    items.sort(key=lambda pair: (pair[0] is not None, pair[0] or datetime.min.replace(tzinfo=UTC)), reverse=True)
    return [row for _ts, row in items]


async def display_board_context(db: AsyncSession, department_id: uuid.UUID) -> dict:
    """PII-free hospital and department heading, the hospital's time zone for the
    board's clock, and upcoming token numbers.

    Strictly token numbers only — never patient name, UHID or visit id.
    """
    department = await db.get(Department, department_id)
    if department is None:
        return {
            "hospital_name": None, "hospital_name_hi": None, "timezone": None,
            "department_name": None, "department_name_hi": None, "waiting_by_queue": [],
        }
    facility = await db.get(Facility, department.facility_id)
    heading = {
        "hospital_name": facility.name if facility else None,
        "hospital_name_hi": facility.name_hi if facility else None,
        "timezone": facility.timezone if facility else None,
        "department_name": department.name,
        "department_name_hi": department.name_hi,
    }
    business_date = await get_business_date(db, department.facility_id)
    # Paused queues too: their patients are still in the room and saw their
    # doctor vanish from the screen without a word.
    todays_queues = (
        await db.execute(
            select(Queue, User.full_name, Room.room_number)
            .outerjoin(User, User.id == Queue.doctor_user_id)
            .outerjoin(Room, Room.id == Queue.room_id)
            .where(
                Queue.department_id == department_id,
                Queue.service_date == business_date,
            )
        )
    ).all()
    if not todays_queues:
        return {**heading, "waiting_by_queue": []}

    queue_ids = [q.id for q, _d, _r in todays_queues]
    waiting_tokens = (
        await db.execute(
            select(QueueToken).where(
                QueueToken.queue_id.in_(queue_ids),
                QueueToken.status.in_(CALLABLE_STATUSES),
            )
        )
    ).scalars().all()
    by_queue: dict[uuid.UUID, list[QueueToken]] = {}
    for tok in waiting_tokens:
        by_queue.setdefault(tok.queue_id, []).append(tok)

    waiting_by_queue = []
    for q, doctor_name, room_number in todays_queues:
        q_tokens = by_queue.get(q.id, [])
        if not q.is_open and not q_tokens:
            continue
        q_tokens.sort(key=lambda t: (t.priority_rank, t.created_at, t.sequence))
        waiting_by_queue.append({
            "queue_id": str(q.id),
            "doctor_name": doctor_name,
            "room_number": room_number,
            "waiting_count": len(q_tokens),
            "next_tokens": [t.token_display for t in q_tokens[:5]],
            "paused": not q.is_open,
        })

    return {**heading, "waiting_by_queue": waiting_by_queue}


# ---------------- ADMIN MANUAL OVERRIDE: CALL NEXT ----------------
async def call_next_token(
    db: AsyncSession,
    queue_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
) -> tuple[QueueToken, dict | None]:
    queue = await _get_scoped_queue(db, queue_id, caller_facility_id, for_update=True)
    if not queue.is_open:
        raise HTTPException(409, "This queue is paused. The head of department can resume it from the department dashboard.")

    stuck = await _find_unresolved_called_token(db, queue_id)
    if stuck is not None:
        raise HTTPException(
            409,
            f"Token {stuck.token_display} is still 'called' and unresolved — "
            f"resolve it first (e.g. admin_force_complete) before calling the next one",
        )

    next_token, pending_event = await _advance_queue(db, queue)
    if next_token is None:
        raise HTTPException(404, "No waiting tokens in this queue")
    return next_token, pending_event


# ---------------- COMPLETE + ADVANCE (automatic trigger core) ----------------
async def _complete_token_and_advance(
    db: AsyncSession, token: QueueToken
) -> tuple[QueueToken, QueueToken | None, dict | None]:
    if token.status not in (QueueTokenStatus.CALLED.value, QueueTokenStatus.IN_SERVICE.value):
        raise HTTPException(409, f"Token must be 'called' or 'in_service' to complete it (currently '{token.status}')")

    queue = (
        await db.execute(select(Queue).where(Queue.id == token.queue_id).with_for_update())
    ).scalar_one_or_none()
    if queue is None:
        raise HTTPException(404, "Queue not found")

    token.status = QueueTokenStatus.COMPLETED.value
    token.completed_at = datetime.now(UTC)
    if queue.now_serving_token_id == token.id:
        queue.now_serving_token_id = None

    await db.flush()
    await db.refresh(token)

    next_token, pending_event = await _advance_queue(db, queue)
    if pending_event is None:
        # Notify waiting-room displays that this counter finished its last
        # patient so the completed token does not stay frozen on the wall TV.
        doctor = await db.get(User, queue.doctor_user_id)
        room = await db.get(Room, queue.room_id) if queue.room_id else None
        pending_event = {
            "channel": queue_channel(queue.department_id),
            "event_type": "queue_idle",
            "payload": {
                "department_id": str(queue.department_id),
                "queue_id": str(queue.id),
                "doctor_name": doctor.full_name if doctor else None,
                "room_number": room.room_number if room else None,
                "token_display": None,
                "now_serving": None,
            },
        }
    return token, next_token, pending_event


async def cancel_live_tokens_for_visit(db: AsyncSession, visit_id: uuid.UUID) -> list[QueueToken]:
    """Cancel the visit's live tokens when the visit ends without care.

    A cancelled or LWBS visit whose token stayed `waiting` kept its place in
    the doctor's queue, so the next "call next" summoned a patient who had
    gone home. The queue is not advanced here; the doctor calls the next
    patient as usual.
    """
    return await end_live_tokens_for_visit(db, visit_id, QueueTokenStatus.CANCELLED.value)


async def end_live_tokens_for_visit(
    db: AsyncSession, visit_id: uuid.UUID, final_status: str
) -> list[QueueToken]:
    """Move every live token of the visit to a terminal status, under lock."""
    tokens = (
        await db.execute(
            select(QueueToken)
            .where(
                QueueToken.visit_id == visit_id,
                QueueToken.status.in_(LIVE_TOKEN_STATUSES),
            )
            .with_for_update()
        )
    ).scalars().all()
    for token in tokens:
        queue = (
            await db.execute(select(Queue).where(Queue.id == token.queue_id).with_for_update())
        ).scalar_one_or_none()
        if queue is not None and queue.now_serving_token_id == token.id:
            queue.now_serving_token_id = None
        token.status = final_status
        if final_status == QueueTokenStatus.NO_SHOW.value:
            token.completed_at = datetime.now(UTC)
    if tokens:
        await db.flush()
    return list(tokens)


async def complete_by_visit_id(
    db: AsyncSession, visit_id: uuid.UUID
) -> tuple[QueueToken, QueueToken | None, dict | None]:
    # Call from prescriptions/orders, same DB transaction, right after
    # creating the prescription/order:
    # await complete_by_visit_id(db, prescription.visit_id)
    token = (
        await db.execute(
            select(QueueToken)
            .where(
                QueueToken.visit_id == visit_id,
                QueueToken.status.in_((QueueTokenStatus.CALLED.value, QueueTokenStatus.IN_SERVICE.value)),
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if token is None:
        raise HTTPException(404, "No currently-called queue token found for this visit")

    return await _complete_token_and_advance(db, token)


async def complete_for_visit_if_active_with_event(
    db: AsyncSession, visit_id: uuid.UUID
) -> tuple[QueueToken | None, dict | None]:
    """Close the queue token for a visit whose consultation just ended and
    return the PII-free Redis display event (token_called or queue_idle) so the
    caller can publish it to the corridor wall board."""
    token = (
        await db.execute(
            select(QueueToken)
            .where(
                QueueToken.visit_id == visit_id,
                QueueToken.status.in_(
                    (QueueTokenStatus.WAITING.value, QueueTokenStatus.CALLED.value,
                     QueueTokenStatus.RECALLED.value, QueueTokenStatus.IN_SERVICE.value)
                ),
            )
            .with_for_update()
        )
    ).scalars().first()
    if token is None:
        return None, None

    if token.status in (QueueTokenStatus.WAITING.value, QueueTokenStatus.RECALLED.value):
        token.status = QueueTokenStatus.CALLED.value
        if token.called_at is None:
            token.called_at = datetime.now(UTC)
        await db.flush()

    completed, _next_token, pending_event = await _complete_token_and_advance(db, token)
    return completed, pending_event


async def complete_for_visit_if_active(
    db: AsyncSession, visit_id: uuid.UUID
) -> QueueToken | None:
    """Close the queue token for a visit whose consultation just ended.

    Tolerant where complete_by_visit_id() is strict, and that difference is the
    bug this exists to fix. complete_by_visit_id() only matches a token in
    CALLED and raises 404 otherwise — but a doctor who sees a patient without
    pressing "call next" leaves the token in WAITING, and a consultation closed
    from the encounter screen has no business 404ing because of it. The result
    was a consultation showing "Completed" beside a patient still listed as
    "Waiting" in the doctor's own queue.

    Returns None, without raising, when there is no active token: an IPD or
    teleconsult visit legitimately has none, and closing those notes must not
    fail because the OPD queue has nothing to advance.
    """
    completed, _event = await complete_for_visit_if_active_with_event(db, visit_id)
    return completed


async def admin_force_complete(
    db: AsyncSession,
    token_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
) -> tuple[QueueToken, QueueToken | None, dict | None]:
    token, _queue = await _get_scoped_token(db, token_id, caller_facility_id, for_update=True)
    return await _complete_token_and_advance(db, token)


# ---------------- PRIORITY ELEVATION ----------------
async def elevate_priority(
    db: AsyncSession,
    token_id: uuid.UUID,
    new_priority: str,
    reason: str,
    caller_sub: str,
    caller_roles: list[str],
    caller_amr: list[str],
    caller_facility_id: uuid.UUID,
) -> QueueToken:
    if new_priority not in PRIORITY_RANK:
        raise HTTPException(422, f"Invalid priority '{new_priority}'")
    if reason is None or len(reason.strip()) < 10:
        raise HTTPException(422, "reason must be at least 10 characters")
 
    token, queue = await _get_scoped_token(db, token_id, caller_facility_id, for_update=True)
 
    if token.status != QueueTokenStatus.WAITING.value:
        raise HTTPException(409, f"Cannot change priority on a token with status '{token.status}'")
 
    # The age rule is only for issuing: here the desk writes a reason, which may
    # be that a card shows another age than the record.
    if new_priority == QueuePriority.PREGNANT.value:
        await _refuse_unfitting_priority(
            db, visit_id=token.visit_id, priority=new_priority, today=await get_business_date(db, queue.facility_id)
        )

    old_priority = token.priority
    old_rank = PRIORITY_RANK[old_priority]
    new_rank = PRIORITY_RANK[new_priority]
 
    if new_rank == old_rank:
        raise HTTPException(422, f"Token is already '{old_priority}'")
 
    caller_user_id, _caller_facility_id, caller_department_id = await resolve_caller_full_context(
        db, caller_sub
    )
 
    if new_rank < old_rank:
        # Elevating -- role must be allowed for the target tier.
        allowed_roles = TIER_ALLOWED_ROLES.get(new_priority, set())
        if not allowed_roles & set(caller_roles):
            raise HTTPException(403, f"Your role cannot set priority to '{new_priority}'")
 
        if new_priority == QueuePriority.DOCTOR_RECALL.value:
            if queue.doctor_user_id != caller_user_id:
                raise HTTPException(403, "doctor_recall may only be set by this queue's own doctor")
 
        if new_priority == QueuePriority.ADMIN_OVERRIDE.value:
            if "hod" not in caller_roles:
                raise HTTPException(403, "admin_override may only be set by hod")
            if caller_department_id != queue.department_id:
                raise HTTPException(403, "hod may only act within their own department")
            if get_settings().mfa_required and "otp" not in caller_amr:
                raise HTTPException(403, "admin_override requires an active MFA session")
    else:
        # Demoting -- only hod, regardless of target tier.
        if "hod" not in caller_roles:
            raise HTTPException(403, "Only hod may lower a token's priority")
        if caller_department_id != queue.department_id:
            raise HTTPException(403, "hod may only act within their own department")
 
    db.add(QueueTokenPriorityChange(
        id=uuid.uuid4(),
        queue_token_id=token.id,
        from_priority=old_priority,
        to_priority=new_priority,
        reason=reason.strip(),
        changed_by=caller_user_id,
    ))
 
    token.priority = new_priority
    token.priority_rank = new_rank
    await db.flush()
    await db.refresh(token)
    return token


# ---------------- LIST QUEUE TOKENS ----------------
async def list_queues(
    db: AsyncSession,
    caller_facility_id: uuid.UUID,
    service_date: date,
    *,
    open_only: bool = True,
) -> list[dict]:
    """Today's queues at the caller's facility, with enough to choose one.

    POST /queue/tokens needs a queue_id and nothing let a receptionist discover
    one: /worklist is a doctor's own list and doctor/admin-only, and creating a
    queue is not the same as finding today's. So the token could only be issued
    by someone who already knew a UUID — which meant, in practice, that it could
    not be issued from a screen at all.

    Scoped to the caller's facility, and to one service_date: queues are unique
    per (department, doctor, service_date), so without the date filter a
    reception screen would offer yesterday's rows alongside today's.

    `waiting_count` is included because it is the number that decides which
    queue a walk-in should join, and asking the client to fetch tokens per
    queue to work it out would be a request per doctor on every page load.
    """
    stmt = select(Queue).where(
        Queue.facility_id == caller_facility_id,
        Queue.service_date == service_date,
    )
    if open_only:
        stmt = stmt.where(Queue.is_open.is_(True))

    queues = (await db.execute(stmt)).scalars().all()
    if not queues:
        return []

    # Resolved in two queries rather than two per queue — this is the first
    # screen of the day for the whole front desk.
    doctor_ids = {q.doctor_user_id for q in queues}
    room_ids = {q.room_id for q in queues if q.room_id}

    doctors = {
        u.id: u for u in (
            await db.execute(select(User).where(User.id.in_(doctor_ids)))
        ).scalars().all()
    }
    rooms = {
        r.id: r for r in (
            await db.execute(select(Room).where(Room.id.in_(room_ids)))
        ).scalars().all()
    } if room_ids else {}

    counts_result = await db.execute(
        select(QueueToken.queue_id, func.count())
        .where(
            QueueToken.queue_id.in_([q.id for q in queues]),
            QueueToken.status.in_(list(CALLABLE_STATUSES)),
        )
        .group_by(QueueToken.queue_id)
    )
    waiting_by_queue = dict(counts_result.all())

    now_serving_ids = [q.now_serving_token_id for q in queues if q.now_serving_token_id]
    now_serving_by_id: dict[uuid.UUID, str] = {}
    if now_serving_ids:
        now_serving_by_id = {
            t.id: t.token_display for t in (
                await db.execute(select(QueueToken).where(QueueToken.id.in_(now_serving_ids)))
            ).scalars().all()
        }
    in_service_by_queue = await _latest_in_service_by_queue(
        db, [q.id for q in queues if not q.now_serving_token_id]
    )

    rows = [
        {
            "id": q.id,
            "department_id": q.department_id,
            "doctor_user_id": q.doctor_user_id,
            "doctor_name": doctors[q.doctor_user_id].full_name if q.doctor_user_id in doctors else None,
            "room_id": q.room_id,
            "room_number": rooms[q.room_id].room_number if q.room_id in rooms else None,
            "display_label": q.display_label,
            "service_date": q.service_date,
            "is_open": q.is_open,
            "waiting_count": waiting_by_queue.get(q.id, 0),
            "now_serving": (
                now_serving_by_id.get(q.now_serving_token_id)
                if q.now_serving_token_id
                else in_service_by_queue.get(q.id)
            ),
        }
        for q in queues
    ]
    # Shortest queue first — the order a receptionist reads it in.
    rows.sort(key=lambda r: (r["waiting_count"], r["doctor_name"] or ""))
    return rows


async def list_queue_tokens(
    db: AsyncSession,
    queue_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
) -> dict:
    queue = await _get_scoped_queue(db, queue_id, caller_facility_id)

    doctor = await db.get(User, queue.doctor_user_id)
    room = await db.get(Room, queue.room_id) if queue.room_id else None
    doctor_name = doctor.full_name if doctor else None
    room_number = room.room_number if room else None

    token_rows = (
        await db.execute(
            select(
                QueueToken,
                Patient.full_name,
                Patient.uhid,
                Patient.thid,
                Visit.reception_counter,
            )
            .outerjoin(Visit, Visit.id == QueueToken.visit_id)
            .outerjoin(Patient, Patient.id == Visit.patient_id)
            .where(
                QueueToken.queue_id == queue_id,
                QueueToken.status != QueueTokenStatus.CANCELLED.value,
            )
        )
    ).all()
    token_rows.sort(
        key=lambda row: (row[0].priority_rank, row[0].created_at, row[0].sequence)
    )
    
    waiting_count = sum(1 for token, *_identity in token_rows if token.status in CALLABLE_STATUSES)

    now_serving = None
    if queue.now_serving_token_id:
        now_serving_token = next(
            (token for token, *_identity in token_rows if token.id == queue.now_serving_token_id),
            None,
        )
        if now_serving_token:
            now_serving = now_serving_token.token_display
    if now_serving is None:
        # Tokens put in service before now_serving was kept in step with it.
        in_service = [
            token for token, *_identity in token_rows
            if token.status == QueueTokenStatus.IN_SERVICE.value
        ]
        if in_service:
            now_serving = max(
                in_service, key=lambda token: token.called_at or token.created_at
            ).token_display

    items = [
        {
            "id": t.id,
            "queue_id": t.queue_id,
            "visit_id": t.visit_id,
            "sequence": t.sequence,
            "token_display": t.token_display,
            "status": t.status,
            "priority": t.priority,
            "created_at": t.created_at,
            "called_at": t.called_at,
            "completed_at": t.completed_at,
            "doctor_name": doctor_name,
            "room_number": room_number,
            "patient_name": patient_name,
            "patient_identifier": uhid or thid,
            "reception_counter": counter,
        }
        for t, patient_name, uhid, thid, counter in token_rows
    ]

    return {"waiting_count": waiting_count, "now_serving": now_serving, "items": items}


# ---------------- ROSTER: CREATE (hod/admin only) ----------------
async def create_roster_entry(
    db: AsyncSession,
    staff_user_id: uuid.UUID,
    department_id: uuid.UUID,
    room_id: uuid.UUID | None,
    shift: str,
    roster_date: date,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> Roster:
    if not ({"hod", "admin"} & set(caller_roles)):
        raise HTTPException(403, "Only hod or admin may assign roster entries")
    if "hod" in caller_roles and caller_department_id != department_id:
        raise HTTPException(403, "hod may only assign staff within their own department")
 
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")

    staff = await db.get(User, staff_user_id)
    if (
        staff is None
        or staff.facility_id != caller_facility_id
        or staff.department_id != department_id
        or not staff.is_active
    ):
        raise HTTPException(404, "Staff member not found")

    if room_id is not None:
        room = await db.get(Room, room_id)
        if room is None or room.department_id != department_id or not room.is_active:
            raise HTTPException(404, "Room not found")
        await _refuse_shared_consulting_room(
            db, room_id=room_id, roster_date=roster_date, shift=shift, staff=staff,
        )
 
    entry = Roster(
        id=uuid.uuid4(),
        staff_user_id=staff_user_id,
        department_id=department_id,
        room_id=room_id,
        shift=shift,
        roster_date=roster_date,
    )
    db.add(entry)
    try:
        await db.flush()
    except IntegrityError as e:
        if getattr(e.orig, "sqlstate", None) == "23505":
            raise HTTPException(
                409,
                "This staff member already has a roster entry for this date/shift",
            ) from e
        raise
    await db.refresh(entry)
    await _audit_roster(db, entry, department, action=AuditAction.CREATE)
    return entry


async def _roster_facts(db: AsyncSession, entry: Roster, department: Department) -> dict:
    """A roster row in words an auditor can read, not ids."""
    staff = await db.get(User, entry.staff_user_id)
    room = await db.get(Room, entry.room_id) if entry.room_id else None
    return {
        "staff": staff.full_name if staff else str(entry.staff_user_id),
        "department": department.name,
        "roster_date": entry.roster_date.isoformat(),
        "shift": entry.shift,
        "room": room.room_number if room else None,
        "is_available": entry.is_available,
    }


async def _audit_roster(
    db: AsyncSession, entry: Roster, department: Department, *, action: str, before: dict | None = None
) -> None:
    """Rosters carry no facility_id, so the automatic trail cannot cover them."""
    await write_audit_log(
        db,
        facility_id=department.facility_id,
        action=action,
        resource_type="rosters",
        resource_id=entry.id,
        department_id=entry.department_id,
        old_value=before,
        new_value=await _roster_facts(db, entry, department),
    )


async def _refuse_shared_consulting_room(
    db: AsyncSession,
    *,
    room_id: uuid.UUID,
    roster_date: date,
    shift: str,
    staff: User,
    exclude_roster_id: uuid.UUID | None = None,
) -> None:
    """Two doctors cannot consult from one room in the same shift.

    QA (15 Dec 2026) rostered Dr. Rahul Sharma and Dr. Priya Agarwal into
    ROOM-01 on the same night shift with no warning, and the waiting-room
    display then sends two queues' patients to one door. Nurses and other
    staff may share a room with a doctor; only doctor-with-doctor clashes.
    The room row is locked first so two HODs assigning it at once serialise.
    """
    doctors = await directory.doctor_subs()
    if staff.keycloak_sub not in doctors:
        return
    await db.execute(select(Room.id).where(Room.id == room_id).with_for_update())
    stmt = (
        select(Roster.id, User.full_name, User.keycloak_sub)
        .join(User, User.id == Roster.staff_user_id)
        .where(
            Roster.room_id == room_id,
            Roster.roster_date == roster_date,
            Roster.shift == shift,
            Roster.is_available.is_(True),
            Roster.staff_user_id != staff.id,
        )
    )
    if exclude_roster_id is not None:
        stmt = stmt.where(Roster.id != exclude_roster_id)
    for _roster_id, other_name, other_sub in (await db.execute(stmt)).all():
        if other_sub in doctors:
            raise HTTPException(
                409,
                detail={
                    "code": "room_already_assigned",
                    "message": f"{other_name} already consults in this room on this shift. Choose another room, or mark them unavailable first.",
                },
            )


# ---------------- ROSTER: ROOM (hod/admin only) ----------------
async def update_roster_room(
    db: AsyncSession,
    roster_id: uuid.UUID,
    room_id: uuid.UUID | None,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> Roster:
    """Set or clear the room on an existing roster row.

    Rows created without a room (the admin roster had no room picker, and the
    seed data has none) could not be given one: there was no update, and a
    second create for the same person/date/shift is a 409. Reception's queue
    cards then said "Room not assigned" all day."""
    if not ({"hod", "admin"} & set(caller_roles)):
        raise HTTPException(403, "Only hod or admin may change roster rooms")
    entry = (
        await db.execute(select(Roster).where(Roster.id == roster_id).with_for_update())
    ).scalar_one_or_none()
    if entry is None:
        raise HTTPException(404, "Roster entry not found")
    department = await db.get(Department, entry.department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Roster entry not found")
    if "admin" not in caller_roles and caller_department_id != entry.department_id:
        raise HTTPException(403, "hod may only act within their own department")

    if room_id is not None:
        room = await db.get(Room, room_id)
        if room is None or room.department_id != entry.department_id or not room.is_active:
            raise HTTPException(404, "Room not found")
        staff = await db.get(User, entry.staff_user_id)
        if staff is not None:
            await _refuse_shared_consulting_room(
                db, room_id=room_id, roster_date=entry.roster_date, shift=entry.shift,
                staff=staff, exclude_roster_id=entry.id,
            )

    before = await _roster_facts(db, entry, department)
    entry.room_id = room_id
    # A clinic already opened from this row without a room picks the room up,
    # so the desk card and the waiting-room screen stop saying "not assigned".
    # A queue that already shows a room is left alone: patients were sent there.
    if room_id is not None:
        queue = (await db.execute(
            select(Queue).where(
                Queue.doctor_user_id == entry.staff_user_id,
                Queue.department_id == entry.department_id,
                Queue.service_date == entry.roster_date,
                Queue.room_id.is_(None),
            )
        )).scalar_one_or_none()
        if queue is not None:
            queue.room_id = room_id
    await db.flush()
    await db.refresh(entry)
    await _audit_roster(db, entry, department, action=AuditAction.UPDATE, before=before)
    return entry


# ---------------- ROSTER: ACTIVE DEPARTMENT STAFF ----------------
async def list_roster_candidates(
    db: AsyncSession,
    department_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
) -> list[dict]:
    """Active staff an HOD may assign, scoped to one facility and department."""
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")

    rows = (
        await db.execute(
            select(User.id, User.full_name, User.designation)
            .where(
                User.facility_id == caller_facility_id,
                User.department_id == department_id,
                User.is_active.is_(True),
            )
            .order_by(User.full_name, User.id)
        )
    ).all()
    return [
        {
            "staff_user_id": staff_user_id,
            "staff_name": staff_name,
            "designation": designation,
        }
        for staff_user_id, staff_name, designation in rows
    ]
 
 
# ---------------- ROSTER: LIST ----------------
async def list_facility_roster(
    db: AsyncSession,
    *,
    roster_date: date,
    facility_id: uuid.UUID,
    department_id: uuid.UUID | None,
) -> list[dict]:
    """One day's roster across the facility (or one department), named."""
    stmt = (
        select(Roster, User.full_name, User.designation, Department.name, Room.room_number)
        .join(Department, Department.id == Roster.department_id)
        .join(User, User.id == Roster.staff_user_id)
        .outerjoin(Room, Room.id == Roster.room_id)
        .where(Department.facility_id == facility_id, Roster.roster_date == roster_date)
    )
    if department_id is not None:
        stmt = stmt.where(Roster.department_id == department_id)
    order = case({"morning": 0, "evening": 1, "night": 2}, value=Roster.shift, else_=3)
    rows = (await db.execute(stmt.order_by(Department.name, order, User.full_name))).all()
    return [
        {
            "id": str(entry.id),
            "staff_user_id": str(entry.staff_user_id),
            "staff_name": name,
            "designation": designation,
            "department_id": str(entry.department_id),
            "department_name": department_name,
            "room_id": str(entry.room_id) if entry.room_id else None,
            "room_number": room_number,
            "shift": entry.shift,
            "roster_date": entry.roster_date.isoformat(),
            "is_available": entry.is_available,
        }
        for entry, name, designation, department_name, room_number in rows
    ]


async def list_roster(
    db: AsyncSession,
    department_id: uuid.UUID,
    roster_date: date,
    caller_facility_id: uuid.UUID,
) -> list[Roster]:
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")
 
    result = await db.execute(
        select(Roster).where(
            Roster.department_id == department_id,
            Roster.roster_date == roster_date,
        )
    )
    return list(result.scalars().all())
 
 
# ---------------- ROSTER: AVAILABILITY (hod/admin only) ----------------
async def update_roster_availability(
    db: AsyncSession,
    roster_id: uuid.UUID,
    is_available: bool,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> tuple[Roster, dict | None]:
    if not ({"hod", "admin"} & set(caller_roles)):
        raise HTTPException(403, "Only hod or admin may change availability")
 
    entry = await db.get(Roster, roster_id)
    if entry is None:
        raise HTTPException(404, "Roster entry not found")
 
    department = await db.get(Department, entry.department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Roster entry not found")
 
    if "hod" in caller_roles and caller_department_id != entry.department_id:
        raise HTTPException(403, "hod may only act within their own department")
 
    if is_available and not entry.is_available and entry.room_id is not None:
        # The room may have been given to another doctor in the meantime. The
        # check ran only when a room was assigned, so marking the first doctor
        # available again put both in it (HOD sheet, 25 and 28 Dec 2026).
        staff = await db.get(User, entry.staff_user_id)
        if staff is not None:
            await _refuse_shared_consulting_room(
                db, room_id=entry.room_id, roster_date=entry.roster_date, shift=entry.shift,
                staff=staff, exclude_roster_id=entry.id,
            )

    before = await _roster_facts(db, entry, department)
    entry.is_available = is_available
    await db.flush()
    await db.refresh(entry)
    await _audit_roster(db, entry, department, action=AuditAction.UPDATE, before=before)
    #only notify the HOD when an ADMIN made this change
    pending_event = None
    if "hod" not in caller_roles and "admin" in caller_roles:
        staff = await db.get(User, entry.staff_user_id)
        payload = {
            "department_id": str(entry.department_id),
            "roster_id": str(entry.id),
            "staff_name": staff.full_name if staff else None,
            "shift": entry.shift,
            "roster_date": entry.roster_date.isoformat(),
            "is_available": is_available,
        }
        db.add(NotificationHistory(
            id=uuid.uuid4(),
            event_type="roster_availability_changed",
            payload=payload,
            department_id=entry.department_id,
            # The department's facility, not the caller's — an admin may act
            # across facilities and must not file this under their own.
            facility_id=department.facility_id,
        ))
        await db.flush()
        pending_event = {
            "channel": department_channel(entry.department_id),
            "event_type": "roster_availability_changed",
            "payload": payload,
        }
 
    return entry, pending_event
 
 
# ---------------- QUEUE: PAUSE / RESUME (hod/admin only) ----------------
async def _set_queue_open_state(
    db: AsyncSession,
    queue_id: uuid.UUID,
    is_open: bool,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> tuple[Queue, dict | None]:
    """Pausing doesn't touch a token already CALLED -- that patient still
    gets seen. On resume, _find_unresolved_called_token() blocks further
    advancement until that token is completed. Intentional, not a gap.
    """
    if not ({"hod", "admin"} & set(caller_roles)):
        raise HTTPException(403, "Only hod or admin may pause or resume a queue")
 
    queue = await _get_scoped_queue(db, queue_id, caller_facility_id, for_update=True)
 
    if "hod" in caller_roles and caller_department_id != queue.department_id:
        raise HTTPException(403, "hod may only act within their own department")

    if queue.is_open == is_open:
        # A second press, or two heads at once: nothing changed, so nobody is told.
        return queue, None
    queue.is_open = is_open
    await db.flush()
    await db.refresh(queue)
 
    # HOD notify cascade: reuses the notifications SSE plumbing from task 6.
    doctor = await db.get(User, queue.doctor_user_id)
    payload = {
        "department_id": str(queue.department_id),
        "queue_id": str(queue.id),
        "doctor_name": doctor.full_name if doctor else None,
        "is_open": is_open,
    }
    event_type = "queue_resumed" if is_open else "queue_paused"
    db.add(NotificationHistory(
        id=uuid.uuid4(),
        event_type=event_type,
        payload=payload,
        department_id=queue.department_id,
        facility_id=queue.facility_id,
    ))
    await db.flush()
 
    pending_event = {
        "channel": department_channel(queue.department_id),
        "event_type": event_type,
        "payload": payload,
    }
    return queue, pending_event
 
 
async def pause_queue(
    db: AsyncSession,
    queue_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> tuple[Queue, dict | None]:
    return await _set_queue_open_state(
        db, queue_id, False, caller_facility_id, caller_roles, caller_department_id
    )
 
 
async def resume_queue(
    db: AsyncSession,
    queue_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> tuple[Queue, dict | None]:
    return await _set_queue_open_state(
        db, queue_id, True, caller_facility_id, caller_roles, caller_department_id
    )


# ---------------- HOD DASHBOARD: OVERVIEW ----------------
async def get_hod_dashboard_overview(
    db: AsyncSession,
    department_id: uuid.UUID,
    overview_date: date,
    caller_facility_id: uuid.UUID,
) -> dict:
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")
 
    queues_result = await db.execute(
        select(Queue).where(
            Queue.department_id == department_id,
            Queue.service_date == overview_date,
        )
    )
    queues = list(queues_result.scalars().all())
 
    queue_summaries = []
    for queue in queues:
        result = await list_queue_tokens(db, queue.id, caller_facility_id)
        doctor = await db.get(User, queue.doctor_user_id)
        completed_count = sum(
            1 for item in result["items"]
            if item["status"] == QueueTokenStatus.COMPLETED.value
        )
        in_service_count = sum(
            1 for item in result["items"]
            if item["status"] in (QueueTokenStatus.CALLED.value, QueueTokenStatus.IN_SERVICE.value)
        )
        queue_summaries.append({
            "queue_id": queue.id,
            "doctor_user_id": queue.doctor_user_id,
            "doctor_name": doctor.full_name if doctor else None,
            "room_id": queue.room_id,
            "is_open": queue.is_open,
            "waiting_count": result["waiting_count"],
            "now_serving": result["now_serving"],
            "completed_count": completed_count,
            "in_service_count": in_service_count,
            "waiting": [
                {
                    "token_id": item["id"],
                    "token_display": item["token_display"],
                    "priority": item["priority"],
                    "patient_name": item["patient_name"],
                    "patient_identifier": item["patient_identifier"],
                }
                for item in result["items"]
                if item["status"] == QueueTokenStatus.WAITING.value
            ],
        })
 
    roster_entries = await list_roster(db, department_id, overview_date, caller_facility_id)
 
    return {
        "department_id": department_id,
        "date": overview_date,
        "queues": queue_summaries,
        "roster": [
            {
                "roster_id": r.id,
                "staff_user_id": r.staff_user_id,
                "shift": r.shift,
                "room_id": r.room_id,
                "is_available": r.is_available,
            }
            for r in roster_entries
        ],
    }


 # ---------------- HOD DASHBOARD: PENDING LAB ORDERS ----------------
async def get_pending_lab_orders(
    db: AsyncSession,
    department_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
) -> list[dict]:
    """radiology_order_items has no department_id column (unlike
    lab_order_items) -- flagged separately, not included here yet."""
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")
 
    # Which department ORDERED the test. lab_order_items.department_id is set
    # only when the ordering screen passes one, and the doctor's order form
    # never did, so this panel read "Outstanding lab work (0)" while the
    # doctors' patient list showed the test as Placed (QA Dec 2026). Fall back
    # to the visit's department, then the ordering doctor's department.
    from app.opd.models import Encounter
    from app.orders.models import Order

    provider = User.__table__.alias("ordering_provider")
    result = await db.execute(
        select(LabOrderItem, Patient)
        .join(Order, Order.id == LabOrderItem.order_id)
        .join(Encounter, Encounter.id == Order.encounter_id)
        .join(Visit, Visit.id == Encounter.visit_id)
        .join(Patient, Patient.id == Visit.patient_id)
        .outerjoin(provider, provider.c.id == Encounter.provider_user_id)
        .where(
            Order.facility_id == caller_facility_id,
            func.coalesce(
                LabOrderItem.department_id, Visit.department_id, provider.c.department_id
            ) == department_id,
            # 'released' (0041c) is a verified, reported result: not outstanding.
            LabOrderItem.status.notin_(
                [OrderStatus.COMPLETED.value, OrderStatus.CANCELLED.value, "released"]
            ),
        )
        .order_by(LabOrderItem.created_at)
    )

    now = datetime.now(UTC)
    out = []
    for item, patient in result.all():
        created = item.created_at
        if created.tzinfo is None:
            created = created.replace(tzinfo=UTC)
        elapsed = max(0, int((now - created).total_seconds() // 60))
        threshold = item.estimated_minutes if item.estimated_minutes is not None else 24 * 60
        out.append({
            "lab_order_item_id": item.id,
            "accession_number": item.accession_number,
            "patient_name": patient.full_name,
            "patient_identifier": patient.uhid or patient.thid,
            "test_name": item.test_name,
            "status": item.status,
            "estimated_minutes": item.estimated_minutes,
            "created_at": item.created_at,
            "elapsed_minutes": elapsed,
            "is_overdue": elapsed > threshold,
        })
    return out


# ---------------- HOD DASHBOARD: REASSIGN TOKEN (hod/admin only) ----------------
async def reassign_token(
    db: AsyncSession,
    token_id: uuid.UUID,
    target_queue_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> QueueToken:
    """Moves a waiting patient to a different doctor's queue. The old
    token is marked transferred (kept as a permanent record, not
    deleted); a new token is created in the target queue with the same
    visit_id, token_display, and priority -- only the queue (and
    therefore doctor) changes. Matches the existing comment on
    queue_tokens: "a token can be moved to another doctor (transferred)
    without reprinting the number."
    """
    if not ({"hod", "admin"} & set(caller_roles)):
        raise HTTPException(403, "Only hod or admin may reassign a token")
 
    token, source_queue = await _get_scoped_token(db, token_id, caller_facility_id, for_update=True)
 
    if token.status != QueueTokenStatus.WAITING.value:
        raise HTTPException(
            409,
            detail={
                "code": "token_not_waiting",
                "message": f"Cannot reassign {token.token_display}: the patient is no longer waiting. Refresh the page.",
            },
        )
 
    target_queue = await _get_scoped_queue(db, target_queue_id, caller_facility_id, for_update=True)
 
    if target_queue.department_id != source_queue.department_id:
        raise HTTPException(422, "Can only reassign within the same department")
 
    if "hod" in caller_roles and caller_department_id != source_queue.department_id:
        raise HTTPException(403, "hod may only act within their own department")
 
    if target_queue.id == source_queue.id:
        raise HTTPException(422, "Token is already in this queue")

    if not target_queue.is_open:
        # Nobody is called from a paused queue, so the patient would be lost there.
        raise HTTPException(
            409,
            detail={
                "code": "queue_closed",
                "message": "That doctor's queue is paused. Resume it first, or choose another doctor.",
            },
        )
 
    token.status = QueueTokenStatus.TRANSFERRED.value
 
    next_seq_expr = func.coalesce(func.max(QueueToken.sequence), 0) + 1  # pr-check: ignore
    next_seq = (
        await db.execute(select(next_seq_expr).where(QueueToken.queue_id == target_queue_id))
    ).scalar_one()
 
    new_token = QueueToken(
        id=uuid.uuid4(),
        facility_id=target_queue.facility_id,
        queue_id=target_queue_id,
        visit_id=token.visit_id,
        sequence=next_seq,
        token_display=token.token_display,
        initial_priority=token.initial_priority,
        status=QueueTokenStatus.WAITING.value,
        priority=token.priority,
        priority_rank=token.priority_rank,
    )
    db.add(new_token)
    await db.flush()
    await db.refresh(new_token)
    return new_token


async def hand_over_queue(
    db: AsyncSession,
    source_queue_id: uuid.UUID,
    target_queue_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
    caller_roles: list[str],
    caller_department_id: uuid.UUID | None,
) -> int:
    """Cover for an absent doctor: every waiting patient moves to the covering
    doctor's queue, in the order they would have been seen, and the source
    queue closes so no new token lands there.

    Each move is reassign_token, so the same checks apply to every patient
    (same facility, same department, HOD only in their own department). A
    repeat finds nothing waiting and moves nothing, so retrying is safe.
    """
    source = await _get_scoped_queue(db, source_queue_id, caller_facility_id, for_update=True)
    waiting = (
        await db.execute(
            select(QueueToken.id)
            .where(QueueToken.queue_id == source.id, QueueToken.status == QueueTokenStatus.WAITING.value)
            .order_by(QueueToken.priority_rank, QueueToken.sequence)
        )
    ).scalars().all()
    for token_id in waiting:
        await reassign_token(
            db,
            token_id=token_id,
            target_queue_id=target_queue_id,
            caller_facility_id=caller_facility_id,
            caller_roles=caller_roles,
            caller_department_id=caller_department_id,
        )
    if not waiting:
        # Still enforce the same department and role rules on an empty queue.
        target = await _get_scoped_queue(db, target_queue_id, caller_facility_id)
        if not ({"hod", "admin"} & set(caller_roles)):
            raise HTTPException(403, "Only hod or admin may hand over a queue")
        if target.department_id != source.department_id or target.id == source.id:
            raise HTTPException(422, "Hand over only to another queue in the same department")
        if "hod" in caller_roles and caller_department_id != source.department_id:
            raise HTTPException(403, "hod may only act within their own department")
    source.is_open = False
    await db.flush()
    return len(waiting)


_ELEVATION_ALERT_THRESHOLD = 5  # per §schema: ">5/day by one user is an alert, not a block"
 
 
# ---------------- HOD DASHBOARD: PRIORITY ELEVATION ALERTS ----------------
async def get_priority_elevation_alerts(
    db: AsyncSession,
    department_id: uuid.UUID,
    alert_date: date,
    caller_facility_id: uuid.UUID,
) -> list[dict]:
    """Flags any user who changed >5 token priorities on this date, for
    this department -- matches the schema's documented abuse-detection
    rule exactly. Day boundary is a plain UTC calendar day here, not the
    facility-timezone business date used elsewhere for token numbering --
    acceptable for a monitoring signal, not something patient-facing or
    financial."""
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")
 
    day_start = datetime.combine(alert_date, datetime.min.time(), tzinfo=UTC)
    day_end = day_start + timedelta(days=1)
 
    result = await db.execute(
        select(QueueTokenPriorityChange.changed_by, func.count(QueueTokenPriorityChange.id))
        .join(QueueToken, QueueToken.id == QueueTokenPriorityChange.queue_token_id)
        .join(Queue, Queue.id == QueueToken.queue_id)
        .where(
            Queue.department_id == department_id,
            QueueTokenPriorityChange.changed_at >= day_start,
            QueueTokenPriorityChange.changed_at < day_end,
        )
        .group_by(QueueTokenPriorityChange.changed_by)
        .having(func.count(QueueTokenPriorityChange.id) > _ELEVATION_ALERT_THRESHOLD)
    )
 
    alerts = []
    for changed_by, count in result.all():
        user = await db.get(User, changed_by)
        alerts.append({
            "user_id": changed_by,
            "user_name": user.full_name if user else None,
            "elevation_count": count,
            "date": alert_date,
        })
    return alerts


 # ---------------- HOD DASHBOARD: DEPARTMENT WORKLOAD ----------------
async def get_department_workload(
    db: AsyncSession,
    department_id: uuid.UUID,
    workload_date: date,
    caller_facility_id: uuid.UUID,
) -> dict:
    """DRAFT scope -- the schema/architecture docs list "department
    workload" and "doctor consultation load" as report categories but
    don't specify exact fields. This covers what's directly computable
    from existing queue/token data: total waiting, open vs closed
    queues, and completed-today as a throughput signal. Flag to tech
    lead if a different shape is wanted."""
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")
 
    queues_result = await db.execute(
        select(Queue).where(
            Queue.department_id == department_id,
            Queue.service_date == workload_date,
        )
    )
    queues = list(queues_result.scalars().all())
    queue_ids = [q.id for q in queues]
 
    open_count = sum(1 for q in queues if q.is_open)
    closed_count = len(queues) - open_count
 
    if not queue_ids:
        return {
            "department_id": department_id,
            "date": workload_date,
            "total_waiting": 0,
            "queues_open": 0,
            "queues_closed": 0,
            "completed_today": 0,
        }
 
    waiting_result = await db.execute(
        select(func.count(QueueToken.id)).where(
            QueueToken.queue_id.in_(queue_ids),
            QueueToken.status.in_(CALLABLE_STATUSES),
        )
    )
    total_waiting = waiting_result.scalar_one()
 
    completed_result = await db.execute(
        select(func.count(QueueToken.id)).where(
            QueueToken.queue_id.in_(queue_ids),
            QueueToken.status == QueueTokenStatus.COMPLETED.value,
        )
    )
    completed_today = completed_result.scalar_one()
 
    return {
        "department_id": department_id,
        "date": workload_date,
        "total_waiting": total_waiting,
        "queues_open": open_count,
        "queues_closed": closed_count,
        "completed_today": completed_today,
    }


 # ---------------- HOD DASHBOARD: EMERGENCY ESCALATIONS ----------------
async def get_emergency_escalations(
    db: AsyncSession,
    department_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
) -> list[dict]:
    """DRAFT scope -- "emergency escalations" isn't defined precisely
    anywhere in the schema/architecture docs (checked both directly).
    This surfaces currently-active emergency-priority tokens (waiting or
    called, not yet resolved) for the department, so the HOD can see at
    a glance which critical cases are in play right now. Flag to tech
    lead if a different shape is wanted -- e.g. a durable escalation log
    rather than a live snapshot."""
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")
 
    rows = (await db.execute(
        select(QueueToken, User.full_name.label("doctor_name"))
        .join(Queue, Queue.id == QueueToken.queue_id)
        .outerjoin(User, User.id == Queue.doctor_user_id)
        .where(
            Queue.department_id == department_id,
            QueueToken.priority == QueuePriority.EMERGENCY.value,
            QueueToken.status.in_([QueueTokenStatus.WAITING.value, QueueTokenStatus.CALLED.value]),
        )
    )).all()

    return [
        {
            "token_id": token.id,
            "token_display": token.token_display,
            "status": token.status,
            "doctor_name": doctor_name,
            "created_at": token.created_at,
        }
        for token, doctor_name in rows
    ]
 
# ---------------- HOD DASHBOARD: PENDING APPROVALS (indents) ----------------
async def get_pending_approvals(
    db: AsyncSession,
    department_id: uuid.UUID,
    caller_facility_id: uuid.UUID,
    exclude_created_by: uuid.UUID | None = None,
) -> list[dict]:
    """"Pending approvals" maps to indent approval per the HOD role
    table -- an indent still in status='requested' is waiting on a
    HOD/admin decision. Includes the requested items so the HOD can see
    what's actually being asked for, not just that something is
    pending."""
    department = await db.get(Department, department_id)
    if department is None or department.facility_id != caller_facility_id:
        raise HTTPException(404, "Department not found")

    conditions = [
        Indent.department_id == department_id,
        Indent.status == "requested",
    ]
    if exclude_created_by is not None:
        conditions.append(Indent.created_by != exclude_created_by)

    rows = (await db.execute(
        select(Indent, IndentItem, InventoryItem.name.label("item_name"))
        .outerjoin(IndentItem, IndentItem.indent_id == Indent.id)
        .outerjoin(InventoryItem, InventoryItem.id == IndentItem.item_id)
        .where(*conditions)
        .order_by(Indent.created_at.desc(), IndentItem.id)
    )).all()

    approvals_by_id: dict[uuid.UUID, dict] = {}
    for indent, item, item_name in rows:
        approval = approvals_by_id.setdefault(indent.id, {
            "indent_id": indent.id,
            "department_id": indent.department_id,
            "created_at": indent.created_at,
            "items": [],
        })
        if item is not None:
            approval["items"].append({
                "item_id": item.item_id,
                "item_name": item_name,
                "quantity_requested": item.quantity_requested,
            })

    return list(approvals_by_id.values())


async def _latest_in_service_by_queue(
    db: AsyncSession, queue_ids: list[uuid.UUID]
) -> dict[uuid.UUID, str]:
    """The most recently started In Service token per queue, for queues whose
    now_serving pointer is empty (rows from before start_service_for_visit set it)."""
    if not queue_ids:
        return {}
    rows = (await db.execute(
        select(QueueToken.queue_id, QueueToken.token_display, QueueToken.called_at, QueueToken.created_at)
        .where(
            QueueToken.queue_id.in_(queue_ids),
            QueueToken.status == QueueTokenStatus.IN_SERVICE.value,
        )
    )).all()
    latest: dict[uuid.UUID, tuple] = {}
    for queue_id, display, called_at, created_at in rows:
        stamp = called_at or created_at
        if queue_id not in latest or stamp > latest[queue_id][0]:
            latest[queue_id] = (stamp, display)
    return {queue_id: display for queue_id, (_stamp, display) in latest.items()}


async def start_service_for_visit_with_event(
    db: AsyncSession, visit_id: uuid.UUID
) -> tuple[QueueToken | None, dict | None]:
    """The doctor has opened this patient's consultation: the token is in service.

    Returns both the updated token and the PII-free token_called display event
    so the waiting-room corridor TV updates live when a doctor starts seeing a
    patient directly from their worklist (without admin call-next).
    """
    token = (
        await db.execute(
            select(QueueToken)
            .where(
                QueueToken.visit_id == visit_id,
                QueueToken.status.in_(
                    (QueueTokenStatus.WAITING.value, QueueTokenStatus.CALLED.value,
                     QueueTokenStatus.RECALLED.value)
                ),
            )
            .with_for_update()
        )
    ).scalars().first()
    if token is None:
        return None, None
    if token.called_at is None:
        token.called_at = datetime.now(UTC)
    token.status = QueueTokenStatus.IN_SERVICE.value
    queue = await db.get(Queue, token.queue_id, with_for_update=True)
    pending_event = None
    if queue is not None:
        queue.now_serving_token_id = token.id
        doctor = await db.get(User, queue.doctor_user_id)
        room = await db.get(Room, queue.room_id) if queue.room_id else None
        payload = {
            "department_id": str(queue.department_id),
            "queue_id": str(queue.id),
            "doctor_name": doctor.full_name if doctor else None,
            "room_number": room.room_number if room else None,
            "token_display": token.token_display,
            "now_serving": token.token_display,
        }
        pending_event = {
            "channel": queue_channel(queue.department_id),
            "event_type": "token_called",
            "payload": payload,
        }
    await db.flush()
    return token, pending_event


async def start_service_for_visit(db: AsyncSession, visit_id: uuid.UUID) -> QueueToken | None:
    """The doctor has opened this patient's consultation: the token is in service.

    Nothing moved a token to in_service, so the queue went from Waiting
    straight to Completed and the wait clock kept running while the patient
    was in the room (QA 12 Oct 2026). The first encounter of the visit is the
    evidence the patient is being seen. Returns None when the visit has no
    live token (IPD, emergency, teleconsult).
    """
    token, _event = await start_service_for_visit_with_event(db, visit_id)
    return token
