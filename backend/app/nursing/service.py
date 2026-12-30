"""Nursing service — vitals, eMAR, fluid balance (#390).

BMI and WHR are computed here and never accepted from the client. A derived
value a caller can set is a derived value that can disagree with its inputs,
and a wrong BMI in a chart is read as a measurement rather than as arithmetic.
"""
import uuid
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import case, exists, or_, select
from sqlalchemy.orm import aliased
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Ward
from app.common.enums import AdmissionStatus, MedicationAdministrationStatus
from app.nursing.models import (
    IntakeOutputRecord,
    MedicationAdministration,
    NursingHandoverNote,
    Vitals,
)
from app.orders.models import PrescriptionItem
from app.users import directory
from app.users.models import Facility, User
from app.nursing.schemas import (
    HandoverNoteCreate,
    IntakeOutputCreate, MedicationAdministrationCreate, VitalsCreate,
)


class AdmissionNotFound(Exception):
    def __init__(self, admission_id: uuid.UUID) -> None:
        self.admission_id = admission_id


def _bmi(height_cm: Decimal | None, weight_kg: Decimal | None) -> Decimal | None:
    """kg / m². None unless both inputs are present and height is non-zero."""
    if height_cm is None or weight_kg is None or Decimal(height_cm) == 0:
        return None
    metres = Decimal(height_cm) / Decimal(100)
    return (Decimal(weight_kg) / (metres * metres)).quantize(Decimal("0.1"), ROUND_HALF_UP)


def _whr(waist_cm: Decimal | None, hip_cm: Decimal | None) -> Decimal | None:
    if waist_cm is None or hip_cm is None or Decimal(hip_cm) == 0:
        return None
    return (Decimal(waist_cm) / Decimal(hip_cm)).quantize(Decimal("0.01"), ROUND_HALF_UP)


def require_after_admission(admission: Admission | None, moment: datetime | None) -> None:
    """Refuse a ward entry timed before the patient was admitted.

    Fluid given and incidents could be dated days before the admission they
    belong to (bug sheet, 29 Dec 2026). Compared by the minute: the screens
    send no seconds, so an entry made in the minute of admission is fine.
    """
    if admission is None or moment is None:
        return
    admitted_at = admission.admitted_at.replace(second=0, microsecond=0)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    if admitted_at.tzinfo is None:
        admitted_at = admitted_at.replace(tzinfo=timezone.utc)
    if moment < admitted_at:
        raise HTTPException(422, detail={
            "code": "before_admission",
            "message": "This time is before the patient was admitted. Check the date and time.",
        })


async def record_vitals(
    db: AsyncSession, payload: VitalsCreate, *, recorded_by: uuid.UUID
) -> Vitals:
    """One measurement set, against an encounter (OPD) or an admission (IPD).

    `measured_at` defaults to now but may be backdated — a paper observation
    transcribed an hour later must keep the time it was actually taken, or the
    chart in #193 draws the wrong line.
    """
    vitals = Vitals(
        id=uuid.uuid4(),
        patient_id=payload.patient_id,
        encounter_id=payload.encounter_id,
        admission_id=payload.admission_id,
        measured_at=payload.measured_at or datetime.now(timezone.utc),
        height_cm=payload.height_cm,
        weight_kg=payload.weight_kg,
        bmi=_bmi(payload.height_cm, payload.weight_kg),
        waist_cm=payload.waist_cm,
        hip_cm=payload.hip_cm,
        whr=_whr(payload.waist_cm, payload.hip_cm),
        temp_c=payload.temp_c,
        pulse_bpm=payload.pulse_bpm,
        resp_rate=payload.resp_rate,
        bp_systolic=payload.bp_systolic,
        bp_diastolic=payload.bp_diastolic,
        spo2_pct=payload.spo2_pct,
        pain_score=payload.pain_score,
        created_by=recorded_by,
    )
    db.add(vitals)
    await db.flush()
    await db.refresh(vitals)
    return vitals


async def list_vitals(
    db: AsyncSession,
    patient_id: uuid.UUID,
    *,
    since: datetime | None = None,
    until: datetime | None = None,
) -> list[Vitals]:
    """The time-series behind #193's chart.

    Filtered by patient, NOT by encounter or admission: a patient seen in OPD
    and later admitted has vitals hanging off both, and a chart that showed only
    one side would silently drop half the trend at the moment it matters most.

    Ordered oldest-first — that is the order a chart plots in, and it saves the
    caller reversing it.
    """
    stmt = select(Vitals).where(Vitals.patient_id == patient_id)
    if since is not None:
        stmt = stmt.where(Vitals.measured_at >= since)
    if until is not None:
        stmt = stmt.where(Vitals.measured_at <= until)
    rows = await db.execute(stmt.order_by(Vitals.measured_at.asc()))
    return list(rows.scalars().all())


#: A second "given" for one prescription line inside this window is asked about.
REPEAT_DOSE_WINDOW = timedelta(hours=1)


async def _dose_to_correct(
    db: AsyncSession, payload: MedicationAdministrationCreate
) -> MedicationAdministration | None:
    """The entry a correction points to, from the same admission and line (#HD-17)."""
    if not payload.is_correction and payload.correction_of_id is None:
        return None
    if payload.correction_of_id is None:
        raise HTTPException(400, "correction_of_id is required for a dose correction")
    original = await db.get(MedicationAdministration, payload.correction_of_id)
    if original is None:
        raise HTTPException(404, "Original administration record to correct not found")
    if original.admission_id != payload.admission_id or original.prescription_item_id != payload.prescription_item_id:
        raise HTTPException(400, "Correction must belong to the same admission and prescription item")
    return original


async def record_administration(
    db: AsyncSession, payload: MedicationAdministrationCreate, *, recorded_by: uuid.UUID
) -> MedicationAdministration:
    """One eMAR entry. `held` and `refused` carry a reason; the schema and the
    0043 CHECK both enforce it, deliberately — the API should reject it with a
    422 that names the field, and the database should still refuse if anything
    ever writes around the API."""
    # 0. Verify admission is active ('admitted') when an admission row exists
    admission = await db.get(Admission, payload.admission_id)
    if admission is not None and admission.status != AdmissionStatus.ADMITTED.value:
        raise HTTPException(
            409,
            detail={
                "code": "admission_not_active",
                "message": f"Cannot administer dose: admission is '{admission.status}', not 'admitted'",
            },
        )

    # 1. Validate prescription item exists and is not stopped (#HD-17)
    # Serialize administrations for this prescription item before checking for
    # an existing dose. A check-then-insert without a lock lets two nurses both pass.
    item = (await db.execute(
        select(PrescriptionItem).where(PrescriptionItem.id == payload.prescription_item_id)
        .with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if item is None:
        raise HTTPException(404, "Prescription item not found")
    original = await _dose_to_correct(db, payload)
    # A correction is about the dose it corrects, so it keeps that dose's time.
    given_at = payload.administered_at or (
        original.administered_at if original is not None else datetime.now(timezone.utc))
    # A dose given before the stop may still be charted, and a wrong entry may
    # still be corrected: what happened stays on the record.
    too_late = given_at >= item.stopped_at if item.stopped_at is not None else original is None
    if (item.status in ("stopped", "cancelled") and too_late
            and (original is None or payload.status == MedicationAdministrationStatus.GIVEN.value)):
        raise HTTPException(409, {
            "code": "medicine_stopped",
            "message": "This medicine has been stopped by the doctor. No more doses can be recorded.",
        })

    # Doses that a later entry corrected no longer count on their own.
    corrected = select(MedicationAdministration.correction_of_id).where(
        MedicationAdministration.prescription_item_id == payload.prescription_item_id,
        MedicationAdministration.correction_of_id.is_not(None),
    )
    withdrawn = corrected.where(
        MedicationAdministration.status == MedicationAdministrationStatus.ENTERED_IN_ERROR.value)

    # 2. Concurrency safeguard: prevent duplicate dose for same schedule (#HD-17)
    if payload.scheduled_at is not None and not (payload.is_correction or payload.correction_of_id):
        existing = (
            await db.execute(
                select(MedicationAdministration).where(
                    MedicationAdministration.prescription_item_id == payload.prescription_item_id,
                    MedicationAdministration.scheduled_at == payload.scheduled_at,
                    MedicationAdministration.is_correction.is_(False),
                    MedicationAdministration.id.not_in(withdrawn),
                ).limit(1)
            )
        ).scalars().first()
        if existing is not None:
            raise HTTPException(
                409,
                f"A dose for this scheduled time was already recorded at {existing.administered_at.isoformat()}",
            )

    # The check above needs a scheduled time, which the ward screen doesn't send:
    # the same dose was saved twice within a minute without a word (FT walkthrough,
    # Dec 2026). A second dose inside the hour is sometimes right, so it is asked
    # about rather than refused for good.
    if (payload.status == MedicationAdministrationStatus.GIVEN.value and not payload.confirm_repeat
            and not (payload.is_correction or payload.correction_of_id)):
        recent = (
            await db.execute(
                select(MedicationAdministration.administered_at).where(
                    MedicationAdministration.prescription_item_id == payload.prescription_item_id,
                    MedicationAdministration.admission_id == payload.admission_id,
                    MedicationAdministration.status == MedicationAdministrationStatus.GIVEN.value,
                    MedicationAdministration.id.not_in(corrected),
                    MedicationAdministration.administered_at > given_at - REPEAT_DOSE_WINDOW,
                    MedicationAdministration.administered_at < given_at + REPEAT_DOSE_WINDOW,
                ).order_by(MedicationAdministration.administered_at.desc()).limit(1)
            )
        ).scalar_one_or_none()
        if recent is not None:
            raise HTTPException(409, {
                "code": "dose_recently_given",
                "message": "This medicine is already recorded as given within the last hour. "
                           "Check the chart, and confirm if it is really given again.",
                "given_at": recent.isoformat(),
            })

    # 3. Determine acknowledgement requirement (STAT / URGENT orders require clinician sign-off) (#HD-20)
    requires_ack = payload.requires_acknowledgement or (item is not None and item.priority in ("stat", "urgent"))

    record = MedicationAdministration(
        id=uuid.uuid4(),
        prescription_item_id=payload.prescription_item_id,
        admission_id=payload.admission_id,
        patient_id=payload.patient_id,
        scheduled_at=payload.scheduled_at,
        administered_at=given_at,
        status=payload.status,
        dose_given=payload.dose_given,
        reason=payload.reason,
        notes=payload.notes,
        route=payload.route or (item.route if item else None),
        correction_of_id=payload.correction_of_id,
        is_correction=bool(payload.is_correction or payload.correction_of_id),
        correction_reason=payload.correction_reason,
        requires_acknowledgement=requires_ack,
        created_by=recorded_by,
    )
    db.add(record)
    await db.flush()
    await db.refresh(record)
    # So the 201 body has the same shape as the list rows — a client should not
    # have to know that one carries the drug name and the other does not.
    return await _attach_medicine(db, record)


async def acknowledge_administration(
    db: AsyncSession,
    administration_id: uuid.UUID,
    *,
    acknowledged_by: uuid.UUID,
    facility_id: uuid.UUID | None = None,
    notes: str | None = None,
) -> MedicationAdministration:
    """Doctor sign-off for STAT, PRN or high-alert medication administration (#HD-20)."""
    record = await db.get(MedicationAdministration, administration_id)
    if record is None:
        raise HTTPException(404, "Medication administration record not found")
    if facility_id is not None:
        in_facility = (
            await db.execute(
                select(Admission.id)
                .join(Ward, Ward.id == Admission.ward_id)
                .where(
                    Admission.id == record.admission_id,
                    Ward.facility_id == facility_id,
                )
            )
        ).scalar_one_or_none()
        if in_facility is None:
            raise HTTPException(404, "Medication administration record not found")
    record.acknowledged_by = acknowledged_by
    record.acknowledged_at = datetime.now(timezone.utc)
    if notes:
        record.notes = f"{record.notes}\n[Ack note]: {notes}" if record.notes else f"[Ack note]: {notes}"
    await db.flush()
    await db.refresh(record)
    return await _attach_medicine(db, record)


async def _attach_medicine(db: AsyncSession, record: MedicationAdministration) -> MedicationAdministration:
    """Copy the prescribed drug name, dose, route, priority, and actor names onto one record.

    Same reason as the join in list_administrations: a caller holding only
    prescription_item_id cannot say what was given.
    """
    item = await db.get(PrescriptionItem, record.prescription_item_id)
    record.medicine_name = item.medicine_name if item else None
    record.dosage = item.dosage if item else None
    if not record.route:
        record.route = item.route if item else None
    record.priority = item.priority if item else None
    admin_user = await db.get(User, record.created_by) if record.created_by else None
    ack_user = await db.get(User, record.acknowledged_by) if record.acknowledged_by else None
    record.administered_by_name = admin_user.full_name if admin_user else None
    record.acknowledged_by_name = ack_user.full_name if ack_user else None
    return record


async def list_administrations(
    db: AsyncSession, admission_id: uuid.UUID
) -> list[MedicationAdministration]:
    """The ward eMAR table for one admission, most recent first.

    Joined to prescription_items for the drug name, prescribed dose, route and priority,
    and to users for administered_by_name and acknowledged_by_name.
    """
    admin_user = aliased(User)
    ack_user = aliased(User)
    rows = await db.execute(
        select(
            MedicationAdministration,
            PrescriptionItem.medicine_name,
            PrescriptionItem.dosage,
            PrescriptionItem.route,
            PrescriptionItem.priority,
            admin_user.full_name.label("administered_by_name"),
            ack_user.full_name.label("acknowledged_by_name"),
        )
        .outerjoin(
            PrescriptionItem,
            PrescriptionItem.id == MedicationAdministration.prescription_item_id,
        )
        .outerjoin(admin_user, admin_user.id == MedicationAdministration.created_by)
        .outerjoin(ack_user, ack_user.id == MedicationAdministration.acknowledged_by)
        .where(MedicationAdministration.admission_id == admission_id)
        .order_by(MedicationAdministration.administered_at.desc())
    )

    records: list[MedicationAdministration] = []
    for record, medicine_name, dosage, route, priority, admin_name, ack_name in rows.all():
        record.medicine_name = medicine_name
        record.dosage = dosage
        if not record.route:
            record.route = route
        record.priority = priority
        record.administered_by_name = admin_name
        record.acknowledged_by_name = ack_name
        records.append(record)
    return records


async def record_intake_output(
    db: AsyncSession, payload: IntakeOutputCreate, *, recorded_by: uuid.UUID
) -> IntakeOutputRecord:
    require_after_admission(await db.get(Admission, payload.admission_id), payload.recorded_at)
    record = IntakeOutputRecord(
        id=uuid.uuid4(),
        admission_id=payload.admission_id,
        recorded_at=payload.recorded_at or datetime.now(timezone.utc),
        entry_type=payload.entry_type,
        volume_ml=payload.volume_ml,
        notes=payload.notes,
        created_by=recorded_by,
    )
    db.add(record)
    await db.flush()
    await db.refresh(record)
    return record


async def fluid_balance(db: AsyncSession, admission_id: uuid.UUID) -> dict:
    """Running intake/output totals for one admission, and the entries behind them.

    Direction comes from the entry_type prefix, not from the sign of volume_ml,
    which 0023's CHECK keeps positive. That is why a new IntakeOutputType value
    must keep the intake_/output_ prefix convention — anything else silently
    lands in neither total.
    """
    rows = await db.execute(
        select(IntakeOutputRecord, User.full_name)
        .outerjoin(User, User.id == IntakeOutputRecord.created_by)
        .where(IntakeOutputRecord.admission_id == admission_id)
        .order_by(IntakeOutputRecord.recorded_at.desc(), IntakeOutputRecord.created_at.desc())
    )
    intake = output = 0
    entries: list[IntakeOutputRecord] = []
    for record, recorded_by_name in rows.all():
        if record.entry_type.startswith("intake_"):
            intake += record.volume_ml
        elif record.entry_type.startswith("output_"):
            output += record.volume_ml
        record.created_by_name = recorded_by_name
        entries.append(record)
    return {
        "admission_id": admission_id,
        "total_intake_ml": intake,
        "total_output_ml": output,
        "net_ml": intake - output,
        "entries": entries,
    }


#: Re-exported so callers can compare without importing the enum module.
GIVEN = MedicationAdministrationStatus.GIVEN.value


# ============================================================ order check-off (#210)
#
# The nurse task queue. Uses orders.status plus 0045's accepted/completed
# evidence columns rather than a parallel nursing_tasks table: a nurse checking
# off a doctor's order is the same state transition a lab tech performs when
# accepting a sample, and two tables answering "what is outstanding?" would
# disagree the first time an order completed through the other path.

from app.common.enums import OrderStatus  # noqa: E402
from app.orders.models import Order  # noqa: E402


class OrderNotFound(Exception):
    def __init__(self, order_id: uuid.UUID) -> None:
        self.order_id = order_id


class OrderAlreadyCompleted(Exception):
    """Re-completing would overwrite who checked it off, and when."""

    def __init__(self, order_id: uuid.UUID, completed_at) -> None:
        self.order_id = order_id
        self.completed_at = completed_at


class OrderCancelledError(Exception):
    """A cancelled order cannot be accepted or completed."""

    def __init__(self, order_id: uuid.UUID) -> None:
        self.order_id = order_id


class DiagnosticOrderRequiresFulfillment(Exception):
    """Diagnostic orders (lab, radiology) cannot be completed by generic nursing check-off."""

    def __init__(self, order_id: uuid.UUID, order_type: str) -> None:
        self.order_id = order_id
        self.order_type = order_type


async def _resolve_tz(db: AsyncSession, facility_id: uuid.UUID | None) -> ZoneInfo:
    if facility_id is not None:
        tz_name = (
            await db.execute(select(Facility.timezone).where(Facility.id == facility_id))
        ).scalar_one_or_none()
        if tz_name:
            return ZoneInfo(tz_name)
    return ZoneInfo("Asia/Kolkata")


async def pending_orders(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID | None = None,
    patient_id: uuid.UUID | None = None,
    order_type: str | None = None,
    ward_id: uuid.UUID | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    limit: int = 50,
    offset: int = 0,
) -> list[Order]:
    """Everything still outstanding — the queue in #210.

    'Outstanding' is placed / accepted / in_progress. Cancelled orders are not
    tasks, and completed ones have their evidence recorded. Ordered by priority
    (STAT -> urgent -> routine), newest-first within each tier.
    """
    open_statuses = (
        OrderStatus.PLACED.value,
        OrderStatus.ACCEPTED.value,
        OrderStatus.IN_PROGRESS.value,
    )
    stmt = select(Order).where(Order.status.in_(open_statuses))
    if facility_id is not None:
        stmt = stmt.where(Order.facility_id == facility_id)
    if patient_id is not None:
        stmt = stmt.where(Order.patient_id == patient_id)
    if order_type is not None:
        stmt = stmt.where(Order.order_type == order_type)
    if ward_id is not None:
        ward_adm_subq = (
            select(Admission.id)
            .join(Ward, Ward.id == Admission.ward_id)
            .where(
                Admission.patient_id == Order.patient_id,
                Admission.ward_id == ward_id,
                Admission.status == AdmissionStatus.ADMITTED.value,
            )
        )
        if facility_id is not None:
            ward_adm_subq = ward_adm_subq.where(Ward.facility_id == facility_id)
        stmt = stmt.where(exists(ward_adm_subq))
    if date_from is not None or date_to is not None:
        tz = await _resolve_tz(db, facility_id)
        if date_from is not None:
            start_utc = datetime.combine(date_from, time.min, tzinfo=tz).astimezone(timezone.utc)
            stmt = stmt.where(Order.ordered_at >= start_utc)
        if date_to is not None:
            end_utc = datetime.combine(date_to + timedelta(days=1), time.min, tzinfo=tz).astimezone(timezone.utc)
            stmt = stmt.where(Order.ordered_at < end_utc)

    priority_rank = case(
        (Order.priority == "stat", 0),
        (Order.priority == "urgent", 1),
        (Order.priority == "routine", 2),
        else_=3,
    )
    rows = await db.execute(
        stmt.order_by(priority_rank.asc(), Order.ordered_at.desc())
        .limit(limit)
        .offset(offset)
    )
    return list(rows.scalars().all())


async def accept_order(
    db: AsyncSession, order_id: uuid.UUID, *, accepted_by: uuid.UUID
) -> Order:
    """Take ownership of an order. Idempotent: re-accepting keeps the first
    acceptance, because the first is the one that says when the ward picked
    it up."""
    stmt = select(Order).where(Order.id == order_id).with_for_update()
    result = await db.execute(stmt)
    order = result.scalar_one_or_none()
    if order is None:
        raise OrderNotFound(order_id)

    if order.status == OrderStatus.CANCELLED.value:
        raise OrderCancelledError(order_id)

    if order.accepted_at is None:
        order.accepted_at = datetime.now(timezone.utc)
        order.accepted_by = accepted_by
        if order.status == OrderStatus.PLACED.value:
            order.status = OrderStatus.ACCEPTED.value
        await db.flush()
        await db.refresh(order)
    return order


async def complete_order(
    db: AsyncSession,
    order_id: uuid.UUID,
    *,
    completed_by: uuid.UUID,
    note: str | None = None,
    allow_diagnostic: bool = False,
) -> Order:
    """Check off an order: who, when, and optionally why it went the way it did.

    Refuses to re-complete. A second check-off would overwrite the first
    timestamp and actor, and in a dispute about when something was given, the
    original entry is the only one that matters.
    """
    stmt = select(Order).where(Order.id == order_id).with_for_update()
    result = await db.execute(stmt)
    order = result.scalar_one_or_none()
    if order is None:
        raise OrderNotFound(order_id)
    if order.status == OrderStatus.CANCELLED.value:
        raise OrderCancelledError(order_id)
    if order.order_type in ("lab", "radiology") and not allow_diagnostic:
        raise DiagnosticOrderRequiresFulfillment(order_id, order.order_type)
    if order.completed_at is not None:
        raise OrderAlreadyCompleted(order_id, order.completed_at)

    now = datetime.now(timezone.utc)
    # A directly-completed order was implicitly accepted at the same moment;
    # leaving accepted_at NULL would lose that it was ever picked up.
    if order.accepted_at is None:
        order.accepted_at = now
        order.accepted_by = completed_by
    order.completed_at = now
    order.completed_by = completed_by
    order.completion_note = note
    order.status = OrderStatus.COMPLETED.value

    await db.flush()
    await db.refresh(order)
    return order


async def record_handover_note(
    db: AsyncSession,
    payload: HandoverNoteCreate,
    *,
    recorded_by: uuid.UUID,
    facility_id: uuid.UUID,
) -> NursingHandoverNote:
    """Record one SBAR shift handover.

    The receiving nurse is validated here rather than trusted from the body:
    an id that is inactive, belongs to another facility or does not exist would
    otherwise be stored as the person who accepted responsibility for a
    patient, and the handover would name somebody who never took it.

    Handing over to yourself is refused. It is the one case that looks like a
    handover in every report and transfers nothing.
    """
    if payload.handed_over_to == recorded_by:
        raise HTTPException(
            422, "A handover must name a different nurse as the receiver."
        )

    # Through the ORM rather than raw SQL: `users.id` is a UUID column, and a
    # textual comparison against it binds a string on SQLite and silently
    # matches nothing — the same shape as the fixture trap in CLAUDE.md.
    receiver = (
        await db.execute(
            select(User.id).where(
                User.id == payload.handed_over_to,
                User.facility_id == facility_id,
                User.is_active.is_(True),
            )
        )
    ).scalar_one_or_none()
    # 404, not 403: a 403 would confirm the user exists at another facility.
    if receiver is None:
        raise HTTPException(404, "Receiving nurse not found")

    note = NursingHandoverNote(
        id=uuid.uuid4(),
        admission_id=payload.admission_id,
        shift=payload.shift.value,
        situation=payload.situation,
        background=payload.background,
        assessment=payload.assessment,
        recommendation=payload.recommendation,
        handed_over_to=payload.handed_over_to,
        created_by=recorded_by,
    )
    db.add(note)
    await db.flush()
    await db.refresh(note)
    return note


async def list_handover_notes(
    db: AsyncSession, admission_id: uuid.UUID
) -> list[dict]:
    """Handovers for one admission, most recent first.

    Names are resolved in the same query. The ward board renders a list of
    these, and a per-row user fetch is the N+1 that makes a screen a nurse
    refreshes constantly feel broken.
    """
    receiver = aliased(User)
    author = aliased(User)
    rows = (
        await db.execute(
            select(
                NursingHandoverNote,
                receiver.full_name.label("handed_over_to_name"),
                author.full_name.label("created_by_name"),
            )
            .outerjoin(receiver, receiver.id == NursingHandoverNote.handed_over_to)
            .outerjoin(author, author.id == NursingHandoverNote.created_by)
            .where(NursingHandoverNote.admission_id == admission_id)
            .order_by(NursingHandoverNote.created_at.desc())
        )
    ).all()
    return [
        {
            "id": note.id,
            "admission_id": note.admission_id,
            "shift": note.shift,
            "situation": note.situation,
            "background": note.background,
            "assessment": note.assessment,
            "recommendation": note.recommendation,
            "handed_over_to": note.handed_over_to,
            "handed_over_to_name": receiver_name,
            "created_by": note.created_by,
            "created_by_name": author_name,
            "created_at": note.created_at,
        }
        for note, receiver_name, author_name in rows
    ]


async def list_handover_candidates(
    db: AsyncSession, *, facility_id: uuid.UUID, exclude_user_id: uuid.UUID,
    search: str | None = None,
) -> list[User]:
    """Colleagues this nurse can hand over to.

    Facility-scoped, active-only and self-excluding, because each of those is a
    rule record_handover_note already enforces — a picker that offers a name the
    write path will refuse is worse than an empty one.

    Nurses only. The list used to hold every colleague, cut at ten names, so a
    nurse was offered doctors and the chief pharmacist and no nurse at all
    (QA, 24 Dec 2026). Keycloak holds the roles; `realm_role_members` caches
    the answer for a minute and refuses with a 503 when it cannot ask, so the
    form never falls back to the unfiltered list.
    """
    nurses = await directory.realm_role_members("nurse")
    statement = select(User).where(
        User.facility_id == facility_id,
        User.id != exclude_user_id,
        User.is_active.is_(True),
        User.keycloak_sub.in_(nurses),
    )
    if search and search.strip():
        from app.common.search import escape_like

        term = f"%{escape_like(search)}%"
        statement = statement.where(
            or_(User.full_name.ilike(term, escape="\\"), User.username.ilike(term, escape="\\"))
        )
    statement = statement.order_by(User.full_name).limit(200)
    return list((await db.execute(statement)).scalars().all())
