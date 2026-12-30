"""Facility pulse capture and the control-room board.

The capture reads clinical tables once per facility every 15 minutes and keeps
only counts. The board reads the latest capture per facility inside the
caller's scope; it never touches clinical tables, so an officer refreshing the
board costs nothing at the hospitals.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import and_, case, delete, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Bed, Ward
from app.audit.models import AuditLog
from app.blood_bank.models import BloodUnit
from app.blood_bank.service import donor_scope
from app.common.patient_scope import facility_timezone
from app.departments.models import Department
from app.equipment.models import Equipment
from app.equipment.service import NOT_WORKING
from app.integrations.abdm.hip.models import AbdmCareContextLink
from app.integrations.abdm.models import ScanShareTicket
from app.inventory.models import InventoryBatch, InventoryItem, StockLocation
from app.mch.models import AncVisit, Delivery, Pregnancy
from app.monitor.models import DiagnosisDailyCount, FacilityPulse, MonitorScope
from app.opd.models import VISIT_CLOSED_STATUSES, Diagnosis, Encounter, IcdCode, Visit
from app.orders.models import Order, Prescription
from app.pathology.models import LabOrderItem
from app.patients.models import Patient
from app.queue.models import Queue, QueueToken, Roster
from app.users.models import Facility, User

IST = ZoneInfo("Asia/Kolkata")


def utcnow() -> datetime:
    """The board's clock; tests pin it."""
    return datetime.now(UTC)


CAPTURE_INTERVAL = timedelta(minutes=15)
#: Three missed captures before a facility reads as not reporting.
STALE_AFTER = timedelta(minutes=45)
EXPIRY_HORIZON_DAYS = 30

#: Bounds on the drill-down lists: enough to act on, small enough to keep every capture.
DETAIL_LIMIT = 50

_LAB_OPEN = ("placed", "accepted", "in_progress")

# Status thresholds, shown on the board so a red is never unexplained.
BED_RED, BED_AMBER = 90, 75
STOCK_RED = 5


async def capture_facility(db: AsyncSession, facility: Facility, *, now: datetime) -> FacilityPulse:
    """Count one facility's live state. Counts only; no patient identifiers."""
    tz = await facility_timezone(db, facility.id)
    local_today = now.astimezone(tz).date()
    day_start = datetime.combine(local_today, time.min, tzinfo=tz).astimezone(UTC)

    async def count(stmt) -> int:
        return int((await db.execute(stmt)).scalar_one() or 0)

    opd_today = await count(
        select(func.count(Visit.id)).where(
            Visit.facility_id == facility.id, Visit.visit_type == "opd", Visit.visit_date >= day_start
        )
    )
    queue_waiting = await count(
        select(func.count(QueueToken.id)).where(
            QueueToken.facility_id == facility.id,
            QueueToken.status == "waiting",
            QueueToken.created_at >= day_start,
        )
    )
    emergency_open = await count(
        select(func.count(Visit.id)).where(
            Visit.facility_id == facility.id,
            Visit.visit_type == "emergency",
            Visit.status.not_in(VISIT_CLOSED_STATUSES),
        )
    )
    # Occupancy from admissions: beds.status is a mirror and drifts.
    admitted_now = await count(
        select(func.count(Admission.id))
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id == facility.id, Admission.status == "admitted")
    )
    beds_total = await count(
        select(func.count(Bed.id))
        .join(Ward, Ward.id == Bed.ward_id)
        .where(Ward.facility_id == facility.id, Ward.is_active.is_(True), Bed.status != "maintenance")
    )
    lab_pending = await count(
        select(func.count(LabOrderItem.id))
        .join(Order, Order.id == LabOrderItem.order_id)
        .where(Order.facility_id == facility.id, LabOrderItem.status.in_(_LAB_OPEN))
    )
    # An expired batch is stock nobody can dispense, so it does not count.
    usable = case(
        (InventoryBatch.expiry_date >= local_today, InventoryBatch.quantity - InventoryBatch.reserved_quantity),
        else_=0,
    )
    on_hand = (
        select(InventoryBatch.item_id.label("item_id"), func.sum(usable).label("available"))
        .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id)
        .where(StockLocation.facility_id == facility.id)
        .group_by(InventoryBatch.item_id)
        .subquery()
    )
    stock_short_filter = or_(
        on_hand.c.available <= 0,
        and_(InventoryItem.reorder_level > 0, on_hand.c.available < InventoryItem.reorder_level),
    )
    stock_below_reorder = await count(
        select(func.count())
        .select_from(on_hand)
        .join(InventoryItem, InventoryItem.id == on_hand.c.item_id)
        .where(InventoryItem.is_active.is_(True), stock_short_filter)
    )
    batches_expiring_30d = await count(
        select(func.count(InventoryBatch.id))
        .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id)
        .where(
            StockLocation.facility_id == facility.id,
            InventoryBatch.quantity > 0,
            InventoryBatch.expiry_date >= local_today,
            InventoryBatch.expiry_date <= local_today + timedelta(days=EXPIRY_HORIZON_DAYS),
        )
    )
    staff_rostered_today = await count(
        select(func.count(func.distinct(Roster.staff_user_id)))
        .join(Department, Department.id == Roster.department_id)
        .where(
            Department.facility_id == facility.id,
            Roster.roster_date == local_today,
            Roster.is_available.is_(True),
        )
    )
    equipment_total = await count(
        select(func.count(Equipment.id)).where(
            Equipment.facility_id == facility.id, Equipment.status != "retired"
        )
    )
    detail = {
        "wards": await _wards(db, facility.id),
        "stock_short": await _stock_short(db, on_hand),
        "expiring": await _expiring(db, facility.id, local_today),
        "staff": await _staff(db, facility.id, local_today, day_start),
        "equipment": await _equipment_not_working(db, facility.id),
        "equipment_total": equipment_total,
        "blood": await _blood_available(db, facility.id, local_today),
        "adoption": await _adoption_today(db, facility.id, day_start),
        "mch": await _mch(db, facility.id, local_today, day_start),
    }
    pulse = FacilityPulse(
        id=uuid.uuid4(),
        facility_id=facility.id,
        captured_at=now,
        opd_today=opd_today,
        queue_waiting=queue_waiting,
        emergency_open=emergency_open,
        admitted_now=admitted_now,
        beds_total=beds_total,
        lab_pending=lab_pending,
        stock_below_reorder=stock_below_reorder,
        batches_expiring_30d=batches_expiring_30d,
        staff_rostered_today=staff_rostered_today,
        equipment_down=len(detail["equipment"]),
        critical_equipment_down=sum(item["critical"] for item in detail["equipment"]),
        detail=detail,
    )
    db.add(pulse)
    for day in (local_today - timedelta(days=1), local_today):
        await _count_diagnoses(db, facility.id, day, tz)
    return pulse


async def _count_diagnoses(db: AsyncSession, facility_id, day, tz) -> None:
    """Replace one facility-day of diagnosis counts. Recounting yesterday too
    catches diagnoses coded after midnight for a patient seen the day before."""
    start = datetime.combine(day, time.min, tzinfo=tz).astimezone(UTC)
    end = start + timedelta(days=1)
    # Normalise before grouping: "a09" and "A09" are one code, and one patient
    # coded both ways is one case.
    code = func.upper(func.trim(Diagnosis.icd_code))
    rows = (
        await db.execute(
            select(Diagnosis.icd_version, code, func.count(func.distinct(Visit.patient_id)))
            .join(Encounter, Encounter.id == Diagnosis.encounter_id)
            .join(Visit, Visit.id == Encounter.visit_id)
            .where(
                Diagnosis.facility_id == facility_id,
                Diagnosis.diagnosis_type != "differential",
                Diagnosis.created_at >= start,
                Diagnosis.created_at < end,
            )
            .group_by(Diagnosis.icd_version, code)
        )
    ).all()
    await db.execute(
        delete(DiagnosisDailyCount).where(
            DiagnosisDailyCount.facility_id == facility_id, DiagnosisDailyCount.day == day
        )
    )
    db.add_all(
        DiagnosisDailyCount(
            id=uuid.uuid4(), facility_id=facility_id, day=day, icd_version=version,
            icd_code=normalised, patients=patients,
        )
        for version, normalised, patients in rows
    )


def _qty(value) -> str:
    """Quantities travel as decimal strings (a float cannot be reconciled with the ledger)."""
    return format(value or 0, "f")


async def _wards(db: AsyncSession, facility_id) -> list[dict]:
    occupied = (
        select(Admission.ward_id, func.count(Admission.id).label("n"))
        .where(Admission.status == "admitted")
        .group_by(Admission.ward_id)
        .subquery()
    )
    # From the admission, not beds.status: the mirror drifts.
    taken = exists().where(Admission.bed_id == Bed.id, Admission.status == "admitted")
    rows = (
        await db.execute(
            select(
                Ward.name,
                Department.name,
                func.count(Bed.id).filter(Bed.status != "maintenance"),
                func.count(Bed.id).filter(Bed.status == "maintenance"),
                func.count(Bed.id).filter(Bed.status == "cleaning", ~taken),
                func.count(Bed.id).filter(Bed.status.notin_(("maintenance", "cleaning", "reserved")), ~taken),
                func.coalesce(func.max(occupied.c.n), 0),
            )
            .outerjoin(Bed, Bed.ward_id == Ward.id)
            .outerjoin(Department, Department.id == Ward.department_id)
            .outerjoin(occupied, occupied.c.ward_id == Ward.id)
            .where(Ward.facility_id == facility_id, Ward.is_active.is_(True))
            .group_by(Ward.id, Ward.name, Department.name)
            .order_by(Ward.name)
            .limit(DETAIL_LIMIT)
        )
    ).all()
    return [
        {
            "ward": ward,
            "department": department,
            "beds": usable,
            "occupied": int(admitted),
            "free": free,
            "cleaning": cleaning,
            "maintenance": maintenance,
        }
        for ward, department, usable, maintenance, cleaning, free, admitted in rows
    ]


async def _stock_short(db: AsyncSession, on_hand) -> list[dict]:
    short_cond = or_(
        on_hand.c.available <= 0,
        and_(InventoryItem.reorder_level > 0, on_hand.c.available < InventoryItem.reorder_level),
    )
    ratio = case(
        (InventoryItem.reorder_level > 0, on_hand.c.available / InventoryItem.reorder_level),
        else_=0,
    )
    rows = (
        await db.execute(
            select(InventoryItem.name, InventoryItem.strength, on_hand.c.available, InventoryItem.reorder_level)
            .join(on_hand, on_hand.c.item_id == InventoryItem.id)
            .where(InventoryItem.is_active.is_(True), short_cond)
            # Out of stock first, then worst share of the reorder level still on the shelf.
            .order_by(case((on_hand.c.available <= 0, 0), else_=1), ratio.asc(), InventoryItem.name)
            .limit(DETAIL_LIMIT)
        )
    ).all()
    return [
        {"item": name, "strength": strength, "available": _qty(available), "reorder_level": _qty(level)}
        for name, strength, available, level in rows
    ]


async def _expiring(db: AsyncSession, facility_id, local_today) -> list[dict]:
    rows = (
        await db.execute(
            select(InventoryItem.name, InventoryBatch.batch_number, InventoryBatch.expiry_date, InventoryBatch.quantity)
            .join(InventoryItem, InventoryItem.id == InventoryBatch.item_id)
            .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id)
            .where(
                StockLocation.facility_id == facility_id,
                InventoryBatch.quantity > 0,
                InventoryBatch.expiry_date >= local_today,
                InventoryBatch.expiry_date <= local_today + timedelta(days=EXPIRY_HORIZON_DAYS),
            )
            .order_by(InventoryBatch.expiry_date, InventoryItem.name)
            .limit(DETAIL_LIMIT)
        )
    ).all()
    return [
        {"item": name, "batch": batch, "expiry": expiry.isoformat(), "quantity": _qty(quantity)}
        for name, batch, expiry, quantity in rows
    ]


async def _staff(db: AsyncSession, facility_id, local_today, day_start) -> list[dict]:
    """Who is on today's roster, whether they have done anything yet, and how
    many patients wait for them. Staff names are not patient data: they are
    what a district officer needs to arrange cover.

    "Active" is any audited action at this facility since local midnight, or a
    consultation they began. Absence of activity is not proof of absence, so
    the board says "no activity yet", never "absent".
    """
    rostered = (
        await db.execute(
            select(Roster.staff_user_id, User.full_name, User.designation, Department.name,
                   func.string_agg(func.distinct(Roster.shift), ", "))
            .join(Department, Department.id == Roster.department_id)
            .join(User, User.id == Roster.staff_user_id)
            .where(Department.facility_id == facility_id, Roster.roster_date == local_today,
                   Roster.is_available.is_(True))
            .group_by(Roster.staff_user_id, User.full_name, User.designation, Department.name)
            .order_by(Department.name, User.full_name)
            .limit(DETAIL_LIMIT)
        )
    ).all()
    if not rostered:
        return []
    ids = [row[0] for row in rostered]
    active = set(
        (
            await db.execute(
                select(AuditLog.user_id).where(
                    AuditLog.facility_id == facility_id, AuditLog.user_id.in_(ids), AuditLog.created_at >= day_start
                ).distinct()
            )
        ).scalars()
    ) | set(
        (
            await db.execute(
                select(Encounter.provider_user_id).where(
                    Encounter.facility_id == facility_id, Encounter.provider_user_id.in_(ids),
                    Encounter.started_at >= day_start,
                ).distinct()
            )
        ).scalars()
    )
    waiting = dict(
        (
            await db.execute(
                select(Queue.doctor_user_id, func.count(QueueToken.id))
                .join(QueueToken, QueueToken.queue_id == Queue.id)
                .where(Queue.facility_id == facility_id, Queue.service_date == local_today,
                       Queue.doctor_user_id.in_(ids), QueueToken.status == "waiting")
                .group_by(Queue.doctor_user_id)
            )
        ).all()
    )
    shift_order = {"morning": 0, "afternoon": 1, "evening": 2, "night": 3}

    def _ordered_shifts(raw: str | None) -> str | None:
        if not raw:
            return raw
        parts = [p.strip() for p in raw.split(",") if p.strip()]
        return ", ".join(sorted(set(parts), key=lambda s: (shift_order.get(s.lower(), 99), s.lower())))

    return [
        {
            "name": name, "designation": designation, "department": department, "shift": _ordered_shifts(shifts),
            "active_today": user_id in active, "waiting": int(waiting.get(user_id, 0)),
        }
        for user_id, name, designation, department, shifts in rostered
    ]


async def _mch(db: AsyncSession, facility_id, local_today, day_start) -> dict[str, int]:
    """Maternal care counts. High risk is the clinician's flag, never computed."""
    async def count(stmt) -> int:
        return int((await db.execute(stmt)).scalar_one() or 0)

    active = (Pregnancy.facility_id == facility_id, Pregnancy.status == "active")
    return {
        "active_pregnancies": await count(select(func.count(Pregnancy.id)).where(*active)),
        "high_risk": await count(select(func.count(Pregnancy.id)).where(*active, Pregnancy.high_risk.is_(True))),
        "anc_visits_today": await count(
            select(func.count(AncVisit.id)).where(AncVisit.facility_id == facility_id, AncVisit.visit_date == local_today)
        ),
        "deliveries_today": await count(
            select(func.count(Delivery.id)).where(Delivery.facility_id == facility_id, Delivery.delivered_at >= day_start)
        ),
    }


async def _adoption_today(db: AsyncSession, facility_id, day_start) -> dict[str, int]:
    """Digital-health adoption since local midnight: the figures a state reports
    under ABDM's Digital Health Incentive Scheme. Counts only.

    registrations     visits of any type started today
    abha_linked       those visits whose patient has an ABHA number or address
    scan_share        Scan-and-Share tickets checked in today
    prescriptions     e-prescriptions written today
    abdm_records      records whose link to the patient's ABHA was confirmed today.
                      Not care contexts: one is prepared for every finished
                      document, also for patients without an ABHA.
    """
    async def count(stmt) -> int:
        return int((await db.execute(stmt)).scalar_one() or 0)

    visits_today = (Visit.facility_id == facility_id, Visit.visit_date >= day_start)
    linked = func.jsonb_array_elements_text(AbdmCareContextLink.care_context_references).table_valued(
        "value", joins_implicitly=True
    )
    return {
        "registrations": await count(select(func.count(Visit.id)).where(*visits_today)),
        "abha_linked": await count(
            select(func.count(Visit.id))
            .join(Patient, Patient.id == Visit.patient_id)
            .where(*visits_today, or_(Patient.abha_number.is_not(None), Patient.abha_address.is_not(None)))
        ),
        "scan_share": await count(
            select(func.count(ScanShareTicket.id)).where(
                ScanShareTicket.facility_id == facility_id, ScanShareTicket.checked_in_at >= day_start
            )
        ),
        "prescriptions": await count(
            select(func.count(Prescription.id)).where(
                Prescription.facility_id == facility_id, Prescription.created_at >= day_start
            )
        ),
        "abdm_records": await count(
            select(func.count(func.distinct(linked.c.value))).select_from(AbdmCareContextLink, linked).where(
                AbdmCareContextLink.facility_id == facility_id,
                AbdmCareContextLink.status == "confirmed",
                AbdmCareContextLink.confirmed_at >= day_start,
            )
        ),
    }


async def _blood_available(db: AsyncSession, facility_id, local_today) -> dict[str, int]:
    """Units that could be issued now, by group: available, screened as passed,
    not expired (the same test blood_bank.service applies before an issue).
    Blood tables have no facility column; scope through the donor's recorder,
    as blood_bank.service.donor_scope does."""
    rows = (
        await db.execute(
            select(BloodUnit.blood_group, func.count(BloodUnit.id))
            .where(
                BloodUnit.donor_id.in_(donor_scope(facility_id)),
                BloodUnit.status == "available",
                BloodUnit.screening_status == "passed",
                BloodUnit.expiry_date >= local_today,
            )
            .group_by(BloodUnit.blood_group)
        )
    ).all()
    return {group: int(n) for group, n in rows}


async def _equipment_not_working(db: AsyncSession, facility_id) -> list[dict]:
    """Machines down or in maintenance, critical first, longest out first.

    Not bounded by DETAIL_LIMIT: the counts on the board are taken from this
    list, and a count that stopped at 50 would understate a real outage.
    """
    rows = (
        await db.execute(
            select(Equipment)
            .where(Equipment.facility_id == facility_id, Equipment.status.in_(NOT_WORKING))
            .order_by(Equipment.is_critical.desc(), Equipment.status_since)
        )
    ).scalars().all()
    return [
        {
            "name": e.name, "category": e.category, "location": e.location, "critical": e.is_critical,
            "status": e.status, "since": e.status_since.isoformat(), "reason": (e.status_reason or "")[:200] or None,
        }
        for e in rows
    ]


async def capture_all(db: AsyncSession, *, now: datetime | None = None) -> int:
    """Capture every active facility. One facility's failure does not stop the rest."""
    now = now or datetime.now(UTC)
    facilities = (
        await db.execute(select(Facility).where(Facility.is_active.is_(True)).order_by(Facility.code))
    ).scalars().all()
    captured = 0
    for facility in facilities:
        await capture_facility(db, facility, now=now)
        await db.flush()
        captured += 1
    return captured


# ------------------------------------------------------------------ the board


@dataclass(frozen=True)
class Area:
    state_code: str
    district: str | None


async def scope_for(db: AsyncSession, keycloak_sub: str) -> list[Area]:
    rows = (
        await db.execute(select(MonitorScope).where(MonitorScope.keycloak_sub == keycloak_sub))
    ).scalars().all()
    return [Area(row.state_code, row.district) for row in rows]


def _in_scope(areas: list[Area]):
    """Facilities inside any granted area. District names compare case-blind."""
    return or_(
        *(
            and_(
                Facility.state_code == area.state_code,
                func.lower(func.trim(Facility.district)) == area.district.strip().lower(),
            )
            if area.district is not None
            else Facility.state_code == area.state_code
            for area in areas
        )
    )


def _count(n: int, one: str, many: str) -> str:
    """"1 critical machine", never "1 critical machines" (QA 16 Oct 2026)."""
    return f"{n} {one if n == 1 else many}"


def status_details_of(pulse: FacilityPulse | None, *, now: datetime) -> tuple[str, list[str], list[dict]]:
    """Red / amber / green / grey with English prose reasons AND structured reason items for i18n."""
    if pulse is None or now - pulse.captured_at > STALE_AFTER:
        return "grey", ["not reporting"], [{"code": "not_reporting"}]
    rank = {"green": 0, "amber": 1, "red": 2}
    level = "green"
    reasons: list[str] = []
    reason_items: list[dict] = []

    def flag(colour: str, reason: str, item: dict) -> None:
        nonlocal level
        if rank[colour] > rank[level]:
            level = colour
        reasons.append(reason)
        reason_items.append(item)

    occupancy = occupancy_percent(pulse)
    if occupancy is not None and occupancy >= BED_AMBER:
        flag("red" if occupancy >= BED_RED else "amber", f"beds {occupancy}% full", {"code": "beds_full", "percent": occupancy})
    if pulse.stock_below_reorder:
        flag(
            "red" if pulse.stock_below_reorder >= STOCK_RED else "amber",
            f"{_count(pulse.stock_below_reorder, 'medicine', 'medicines')} below reorder level",
            {"code": "medicines_short", "count": pulse.stock_below_reorder},
        )
    if pulse.staff_rostered_today == 0 and pulse.opd_today > 0:
        flag("amber", "patients seen but no staff on today's roster", {"code": "no_staff_rostered"})
    if pulse.critical_equipment_down:
        flag(
            "red",
            f"{_count(pulse.critical_equipment_down, 'critical machine', 'critical machines')} not working",
            {"code": "critical_machines_down", "count": pulse.critical_equipment_down},
        )
    elif pulse.equipment_down:
        flag(
            "amber",
            f"{_count(pulse.equipment_down, 'machine', 'machines')} not working",
            {"code": "machines_down", "count": pulse.equipment_down},
        )
    uncovered = [s for s in (pulse.detail or {}).get("staff", []) if s["waiting"] and not s["active_today"]]
    if uncovered:
        waiting = sum(s["waiting"] for s in uncovered)
        flag(
            "amber",
            f"{_count(waiting, 'patient', 'patients')} waiting for {_count(len(uncovered), 'rostered staff member', 'rostered staff')} with no activity yet",
            {"code": "patients_waiting_idle_staff", "waiting": waiting, "staff": len(uncovered)},
        )
    return level, reasons, reason_items


def status_of(pulse: FacilityPulse | None, *, now: datetime) -> tuple[str, list[str]]:
    """Red / amber / green / grey with the reasons, so a colour is never unexplained."""
    level, reasons, _items = status_details_of(pulse, now=now)
    return level, reasons


def occupancy_percent(pulse: FacilityPulse) -> int | None:
    if pulse.beds_total <= 0:
        return None
    return round(100 * pulse.admitted_now / pulse.beds_total)


async def facility_in_scope(
    db: AsyncSession, areas: list[Area], facility_id
) -> tuple[Facility, FacilityPulse | None] | None:
    """One facility and its latest capture, or None when it is outside the grant.

    None, not a refusal naming the facility: outside the area it does not exist
    for this officer (404, never 403, as everywhere else in HealthDoc).
    """
    if not areas:
        return None
    facility = (
        await db.execute(
            select(Facility).where(Facility.id == facility_id, Facility.is_active.is_(True), _in_scope(areas))
        )
    ).scalar_one_or_none()
    if facility is None:
        return None
    pulse = (
        await db.execute(
            select(FacilityPulse)
            .where(FacilityPulse.facility_id == facility.id)
            .order_by(FacilityPulse.captured_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    return facility, pulse


async def board(
    db: AsyncSession, areas: list[Area], *, now: datetime | None = None
) -> list[tuple[Facility, FacilityPulse | None]]:
    """Latest capture per in-scope facility; a facility never captured has None."""
    now = now or utcnow()
    if not areas:
        return []
    facility_filter = [Facility.is_active.is_(True), _in_scope(areas)]
    latest = (
        select(FacilityPulse.facility_id, func.max(FacilityPulse.captured_at).label("at"))
        .where(FacilityPulse.captured_at >= now - timedelta(days=1))
        .group_by(FacilityPulse.facility_id)
        .subquery()
    )
    rows = (
        await db.execute(
            select(Facility, FacilityPulse)
            .outerjoin(latest, latest.c.facility_id == Facility.id)
            .outerjoin(
                FacilityPulse,
                and_(FacilityPulse.facility_id == Facility.id, FacilityPulse.captured_at == latest.c.at),
            )
            .where(*facility_filter)
            .order_by(Facility.district, Facility.name)
        )
    ).all()
    return [(facility, pulse) for facility, pulse in rows]


# ------------------------------------------------------------------ disease trends

#: Below this many patients a cell is shown as "<5": a rare diagnosis in one
#: block could otherwise point at a person the officer may know.
SMALL_CELL = 5
#: A spike: this week at least double last week, and at least this many cases.
SPIKE_RATIO = 2
SPIKE_MIN = 10
TREND_LIMIT = 30


@dataclass(frozen=True)
class Trend:
    district: str | None
    icd_version: str
    icd_code: str
    title: str | None
    this_week: int
    last_week: int

    @property
    def spike(self) -> bool:
        return self.this_week >= SPIKE_MIN and self.this_week >= SPIKE_RATIO * max(self.last_week, 1)


async def disease_trends(
    db: AsyncSession, areas: list[Area], *, today: date, district: str | None = None
) -> list[Trend]:
    """This week (the 7 days to today) against the 7 days before, per district and code."""
    if not areas:
        return []
    week_start = today - timedelta(days=6)
    previous_start = week_start - timedelta(days=7)
    this_week = func.coalesce(func.sum(DiagnosisDailyCount.patients).filter(DiagnosisDailyCount.day >= week_start), 0)
    last_week = func.coalesce(func.sum(DiagnosisDailyCount.patients).filter(DiagnosisDailyCount.day < week_start), 0)
    filters = [Facility.is_active.is_(True), _in_scope(areas), DiagnosisDailyCount.day >= previous_start,
               DiagnosisDailyCount.day <= today]
    if district:
        filters.append(func.lower(func.trim(Facility.district)) == district.strip().lower())
    rows = (
        await db.execute(
            select(
                Facility.district, DiagnosisDailyCount.icd_version, DiagnosisDailyCount.icd_code,
                func.max(IcdCode.title), this_week, last_week,
            )
            .join(Facility, Facility.id == DiagnosisDailyCount.facility_id)
            .outerjoin(
                IcdCode,
                and_(IcdCode.version == DiagnosisDailyCount.icd_version, IcdCode.code == DiagnosisDailyCount.icd_code),
            )
            .where(*filters)
            .group_by(Facility.district, DiagnosisDailyCount.icd_version, DiagnosisDailyCount.icd_code)
            .order_by(this_week.desc(), DiagnosisDailyCount.icd_code)
            .limit(TREND_LIMIT)
        )
    ).all()
    return [Trend(d, v, c, title, int(now_), int(before)) for d, v, c, title, now_, before in rows]
