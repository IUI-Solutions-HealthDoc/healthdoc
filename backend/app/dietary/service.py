"""Diet orders and meal records.

The rules that matter to a patient: one diet is in force at a time, a nil-by-
mouth patient is never recorded as having been served a meal, a meal is
recorded once, and a discharge stops the diet so the kitchen stops cooking for
an empty bed.
"""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Bed, Ward
from app.allergies.models import Allergy
from app.audit.service import write_audit_log
from app.common.patient_scope import facility_timezone
from app.dietary.models import MEALS, DietOrder, MealService
from app.opd.models import Visit
from app.patients.models import Patient
from app.users.models import User

IST = ZoneInfo("Asia/Kolkata")
_SEVERITY_RANK = {"anaphylaxis": 0, "severe": 1, "moderate": 2, "mild": 3}


class DietError(ValueError):
    def __init__(self, code: str, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def ward_today() -> date:
    return datetime.now(UTC).astimezone(IST).date()


def _clean(value: str | None) -> str | None:
    return (value or "").strip() or None


async def scoped_admission(
    db: AsyncSession, admission_id: uuid.UUID, facility_id: uuid.UUID, *, lock: bool = False,
) -> Admission:
    stmt = (
        select(Admission)
        .join(Visit, Visit.id == Admission.visit_id)
        .where(Admission.id == admission_id, Visit.facility_id == facility_id)
    )
    if lock:
        stmt = stmt.with_for_update(of=Admission)
    admission = (await db.execute(stmt)).scalar_one_or_none()
    if admission is None:
        # 404, never 403: another facility's admission does not exist for this caller.
        raise DietError("admission_not_found", "Admission not found", 404)
    return admission


async def active_order(db: AsyncSession, admission_id: uuid.UUID) -> DietOrder | None:
    return (
        await db.execute(
            select(DietOrder).where(DietOrder.admission_id == admission_id, DietOrder.status == "active")
        )
    ).scalar_one_or_none()


def _stop(order: DietOrder, *, user_id: uuid.UUID | None, reason: str, now: datetime) -> None:
    order.status, order.stopped_at, order.stopped_by, order.stop_reason = "stopped", now, user_id, reason


async def order_diet(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, admission_id: uuid.UUID,
    diet_type: str, instructions: str | None, food_allergies: str | None,
) -> DietOrder:
    admission = await scoped_admission(db, admission_id, facility_id, lock=True)
    if admission.status != "admitted":
        raise DietError("admission_not_active", "This patient is no longer admitted")
    instructions, food_allergies = _clean(instructions), _clean(food_allergies)
    if diet_type == "other" and instructions is None:
        raise DietError("instructions_required", "Say what the diet is: 'Other' tells the kitchen nothing", 422)
    now = datetime.now(UTC)
    current = await active_order(db, admission.id)
    if current is not None:
        if (current.diet_type, current.instructions, current.food_allergies) == (diet_type, instructions, food_allergies):
            raise DietError("diet_unchanged", "This diet is already in force")
        _stop(current, user_id=user_id, reason="Replaced by a new diet order", now=now)
        # Flush the stop before the insert: the partial unique index allows one
        # active order per admission and would refuse them in the other order.
        await db.flush()
    order = DietOrder(
        id=uuid.uuid4(), facility_id=facility_id, admission_id=admission.id, diet_type=diet_type,
        instructions=instructions, food_allergies=food_allergies, status="active", starts_at=now,
        ordered_by=user_id,
    )
    db.add(order)
    await db.flush()
    return order


async def scoped_order(
    db: AsyncSession, order_id: uuid.UUID, facility_id: uuid.UUID, *, lock: bool = False,
) -> DietOrder:
    stmt = select(DietOrder).where(DietOrder.id == order_id, DietOrder.facility_id == facility_id)
    if lock:
        stmt = stmt.with_for_update()
    order = (await db.execute(stmt)).scalar_one_or_none()
    if order is None:
        raise DietError("diet_order_not_found", "Diet order not found", 404)
    return order


async def scoped_meal(
    db: AsyncSession, meal_id: uuid.UUID, facility_id: uuid.UUID, *, lock: bool = False,
) -> MealService:
    stmt = select(MealService).where(MealService.id == meal_id, MealService.facility_id == facility_id)
    if lock:
        stmt = stmt.with_for_update()
    record = (await db.execute(stmt)).scalar_one_or_none()
    if record is None:
        raise DietError("meal_not_found", "Meal record not found", 404)
    return record


async def stop_diet(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, order_id: uuid.UUID, reason: str,
) -> DietOrder:
    order = await scoped_order(db, order_id, facility_id, lock=True)
    if order.status != "active":
        raise DietError("diet_order_stopped", "This diet order has already been stopped")
    reason = _clean(reason)
    if reason is None:
        raise DietError("reason_required", "Say why the diet is stopped", 422)
    _stop(order, user_id=user_id, reason=reason, now=datetime.now(UTC))
    await db.flush()
    return order


async def stop_for_discharge(db: AsyncSession, admission_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Called inside discharge_patient's transaction."""
    current = await active_order(db, admission_id)
    if current is not None:
        _stop(current, user_id=user_id, reason="Patient discharged", now=datetime.now(UTC))


async def record_meal(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, admission_id: uuid.UUID,
    service_date: date, meal: str, status: str, notes: str | None,
) -> MealService:
    admission = await scoped_admission(db, admission_id, facility_id, lock=True)
    if admission.status != "admitted":
        raise DietError("admission_not_active", "This patient is no longer admitted")
    tz = await facility_timezone(db, facility_id)
    today = datetime.now(tz).date()
    if service_date > today:
        raise DietError("meal_in_future", "A meal cannot be recorded for a day that has not come", 422)
    admitted_day = admission.admitted_at.replace(tzinfo=admission.admitted_at.tzinfo or UTC).astimezone(tz).date()
    if service_date < admitted_day:
        raise DietError("meal_before_admission", "That day is before this patient was admitted", 422)
    notes = _clean(notes)
    if status == "not_served" and notes is None:
        raise DietError("reason_required", "Say why the meal was not served", 422)
    order = await active_order(db, admission.id)
    if status != "not_served" and order is not None and order.diet_type == "npo":
        # The one record that must never read as routine. "Refused by patient"
        # would say that a meal was brought to the bedside (NUR-19).
        raise DietError("patient_is_npo", "This patient is nil by mouth. Record the meal as not served.")
    existing = (
        await db.execute(
            select(MealService.id).where(
                MealService.admission_id == admission.id, MealService.service_date == service_date,
                MealService.meal == meal,
            )
        )
    ).first()
    if existing is not None:
        raise DietError("meal_already_recorded", "This meal is already recorded for this patient today")
    record = MealService(
        id=uuid.uuid4(), facility_id=facility_id, admission_id=admission.id,
        diet_order_id=order.id if order else None, service_date=service_date, meal=meal, status=status,
        notes=notes, recorded_by=user_id, recorded_at=datetime.now(UTC),
    )
    db.add(record)
    await db.flush()
    return record


async def correct_meal(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, meal_id: uuid.UUID,
    status: str, notes: str | None, correction_reason: str,
) -> MealService:
    record = await scoped_meal(db, meal_id, facility_id, lock=True)
    admission = await scoped_admission(db, record.admission_id, facility_id, lock=True)
    reason = _clean(correction_reason)
    if reason is None:
        raise DietError("reason_required", "Say why the meal record is being corrected", 422)
    cleaned_notes = _clean(notes)
    if status == "not_served" and cleaned_notes is None:
        raise DietError("reason_required", "Say why the meal was not served", 422)
    order = await active_order(db, admission.id)
    # A refusal from before the nil-by-mouth order stays correctable as one.
    if status not in ("not_served", record.status) and order is not None and order.diet_type == "npo":
        raise DietError("patient_is_npo", "This patient is nil by mouth. Record the meal as not served.")
    old_value = {"status": record.status, "notes": record.notes}
    # Who recorded the meal stays; the correction names its own author.
    record.corrected_from = record.corrected_from or record.status
    record.corrected_at, record.corrected_by, record.correction_reason = datetime.now(UTC), user_id, reason
    record.status = status
    record.notes = cleaned_notes
    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        action="update",
        resource_type="meal_services",
        resource_id=record.id,
        patient_id=admission.patient_id,
        visit_id=admission.visit_id,
        user_id=user_id,
        old_value=old_value,
        new_value={"status": record.status, "notes": record.notes},
        reason=reason,
    )
    return record


async def bulk_record_meals(
    db: AsyncSession, *, facility_id: uuid.UUID, user_id: uuid.UUID, ward_id: uuid.UUID,
    service_date: date, meal: str, notes: str | None = None,
) -> dict[str, int]:
    ward = await db.get(Ward, ward_id)
    if ward is None or ward.facility_id != facility_id:
        raise DietError("ward_not_found", "Ward not found", 404)
    tz = await facility_timezone(db, facility_id)
    today = datetime.now(tz).date()
    if service_date > today:
        raise DietError("meal_in_future", "A meal cannot be recorded for a day that has not come", 422)
    admissions = (
        await db.execute(
            select(Admission)
            .join(Visit, Visit.id == Admission.visit_id)
            .where(
                Visit.facility_id == facility_id,
                Admission.ward_id == ward_id,
                Admission.status == "admitted",
            )
            .with_for_update(of=Admission)
        )
    ).scalars().all()
    if not admissions:
        return {"recorded": 0, "skipped_npo": 0, "already_recorded": 0}
    adm_ids = [a.id for a in admissions]
    orders = {
        o.admission_id: o
        for o in (
            await db.execute(
                select(DietOrder).where(DietOrder.admission_id.in_(adm_ids), DietOrder.status == "active")
            )
        ).scalars()
    }
    existing_ids = set(
        (
            await db.execute(
                select(MealService.admission_id).where(
                    MealService.admission_id.in_(adm_ids),
                    MealService.service_date == service_date,
                    MealService.meal == meal,
                )
            )
        ).scalars().all()
    )
    cleaned_notes = _clean(notes)
    now = datetime.now(UTC)
    recorded = 0
    skipped_npo = 0
    already_recorded = 0
    for admission in admissions:
        if admission.id in existing_ids:
            already_recorded += 1
            continue
        order = orders.get(admission.id)
        if order is not None and order.diet_type == "npo":
            skipped_npo += 1
            continue
        admitted_day = admission.admitted_at.replace(tzinfo=admission.admitted_at.tzinfo or UTC).astimezone(tz).date()
        if service_date < admitted_day:
            continue
        db.add(
            MealService(
                id=uuid.uuid4(),
                facility_id=facility_id,
                admission_id=admission.id,
                diet_order_id=order.id if order else None,
                service_date=service_date,
                meal=meal,
                status="served",
                notes=cleaned_notes,
                recorded_by=user_id,
                recorded_at=now,
            )
        )
        recorded += 1
    await db.flush()
    return {"recorded": recorded, "skipped_npo": skipped_npo, "already_recorded": already_recorded}


async def _names(db: AsyncSession, user_ids: set[uuid.UUID | None]) -> dict[uuid.UUID, str]:
    wanted = {user_id for user_id in user_ids if user_id is not None}
    if not wanted:
        return {}
    return dict((await db.execute(select(User.id, User.full_name).where(User.id.in_(wanted)))).tuples().all())


async def diet_history(db: AsyncSession, admission_id: uuid.UUID) -> list[dict]:
    """Every diet of the stay, newest first, with who ordered and who stopped it."""
    orders = (
        await db.execute(
            select(DietOrder).where(DietOrder.admission_id == admission_id).order_by(DietOrder.starts_at.desc())
        )
    ).scalars().all()
    names = await _names(db, {o.ordered_by for o in orders} | {o.stopped_by for o in orders})
    return [
        {"order": o, "ordered_by_name": names.get(o.ordered_by), "stopped_by_name": names.get(o.stopped_by)}
        for o in orders
    ]


async def meal_history(db: AsyncSession, admission_id: uuid.UUID) -> list[dict]:
    """Every meal of the stay, latest day first and in the day's own order."""
    meals = (
        await db.execute(select(MealService).where(MealService.admission_id == admission_id))
    ).scalars().all()
    meals = sorted(meals, key=lambda m: (-m.service_date.toordinal(), MEALS.index(m.meal)))
    names = await _names(db, {m.recorded_by for m in meals} | {m.corrected_by for m in meals})
    return [
        {"meal": m, "recorded_by_name": names.get(m.recorded_by), "corrected_by_name": names.get(m.corrected_by)}
        for m in meals
    ]


async def _stay_counts(db: AsyncSession, admission_ids: list[uuid.UUID]) -> dict[uuid.UUID, dict[str, int]]:
    """What went wrong with each stay's meals so far, for one line on the card."""
    if not admission_ids:
        return {}
    rows = await db.execute(
        select(
            MealService.admission_id,
            func.count().filter(MealService.status == "refused").label("refused"),
            func.count().filter(MealService.status == "not_served").label("not_served"),
            func.count().filter(MealService.corrected_at.is_not(None)).label("corrected"),
        )
        .where(MealService.admission_id.in_(admission_ids))
        .group_by(MealService.admission_id)
    )
    return {
        row.admission_id: {"refused": row.refused, "not_served": row.not_served, "corrected": row.corrected}
        for row in rows
    }


async def kitchen_board(
    db: AsyncSession, facility_id: uuid.UUID, service_date: date, ward_id: uuid.UUID | None = None,
    ward_clause=None,
) -> list[dict]:
    """Every patient admitted now, by ward and bed, with the diet in force and
    that day's meals. A patient with no diet order is listed too: 'no order'
    is what the kitchen must chase, not a row to hide."""
    stmt = (
        select(Admission, Ward.name, Bed.bed_number, Patient.full_name, Patient.uhid)
        .join(Visit, Visit.id == Admission.visit_id)
        .join(Ward, Ward.id == Admission.ward_id)
        .join(Bed, Bed.id == Admission.bed_id)
        .join(Patient, Patient.id == Admission.patient_id)
        .where(Visit.facility_id == facility_id, Admission.status == "admitted")
        .order_by(Ward.name, Bed.bed_number)
    )
    if ward_id is not None:
        stmt = stmt.where(Admission.ward_id == ward_id)
    if ward_clause is not None:
        stmt = stmt.where(ward_clause)
    rows = (await db.execute(stmt)).all()
    ids = [admission.id for admission, *_ in rows]
    patient_ids = {admission.patient_id for admission, *_ in rows}
    orders = {
        o.admission_id: o
        for o in (
            await db.execute(select(DietOrder).where(DietOrder.admission_id.in_(ids), DietOrder.status == "active"))
        ).scalars()
    } if ids else {}
    meals: dict[uuid.UUID, list[MealService]] = {}
    if ids:
        for m in (
            await db.execute(
                select(MealService).where(MealService.admission_id.in_(ids), MealService.service_date == service_date)
            )
        ).scalars():
            meals.setdefault(m.admission_id, []).append(m)
    stays = await _stay_counts(db, ids)
    allergies_by_patient: dict[uuid.UUID, list[dict[str, str]]] = {}
    if patient_ids:
        allergy_rows = (
            await db.execute(
                select(Allergy).where(Allergy.patient_id.in_(patient_ids), Allergy.status == "active")
            )
        ).scalars().all()
        for a in allergy_rows:
            allergies_by_patient.setdefault(a.patient_id, []).append(
                {
                    "substance_text": a.substance_text,
                    "allergen_type": a.allergen_type,
                    "severity": a.severity,
                }
            )
        for items in allergies_by_patient.values():
            items.sort(
                key=lambda item: (
                    0 if item["allergen_type"] == "food" else 1,
                    _SEVERITY_RANK.get(item["severity"], 9),
                    item["substance_text"].lower(),
                )
            )
    return [
        {
            "admission_id": admission.id,
            "ward_id": admission.ward_id,
            "ward_name": ward_name,
            "bed_number": bed_number,
            "admitted_at": admission.admitted_at,
            "stay": stays.get(admission.id, {"refused": 0, "not_served": 0, "corrected": 0}),
            "patient_name": full_name,
            "uhid": uhid,
            "diet": orders.get(admission.id),
            "meals": meals.get(admission.id, []),
            "recorded_allergies": allergies_by_patient.get(admission.patient_id, []),
        }
        for admission, ward_name, bed_number, full_name, uhid in rows
    ]


def build_tallies(rows: list[dict]) -> tuple[dict[str, int], list[dict]]:
    """Aggregate active patient counts by diet type and by ward for kitchen production sheets."""
    diet_tally: dict[str, int] = {}
    by_ward: dict[uuid.UUID, dict] = {}
    for row in rows:
        diet = row["diet"]
        key = diet.diet_type if diet is not None else "no_order"
        diet_tally[key] = diet_tally.get(key, 0) + 1
        wid = row["ward_id"]
        entry = by_ward.get(wid)
        if entry is None:
            entry = {
                "ward_id": wid,
                "ward_name": row["ward_name"],
                "total_patients": 0,
                "no_order_count": 0,
                "npo_count": 0,
                "diet_counts": {},
            }
            by_ward[wid] = entry
        entry["total_patients"] += 1
        if diet is None:
            entry["no_order_count"] += 1
        elif diet.diet_type == "npo":
            entry["npo_count"] += 1
        entry["diet_counts"][key] = entry["diet_counts"].get(key, 0) + 1
    ward_tally = sorted(by_ward.values(), key=lambda item: item["ward_name"].lower())
    return diet_tally, ward_tally
