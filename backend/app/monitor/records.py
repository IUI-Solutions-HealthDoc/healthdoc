"""Control-room patient records, diagnostics and ward services (owner request, 1 Dec 2026).

The control room was built aggregate-only, with patients masked. The owner
asked for the officer to see each patient's journey by name: arrival and
consultation times, the doctor who saw them, diagnosis, medicines prescribed
and whether the pharmacy dispensed them, lab tests with results, and imaging
with the report. Read only. Every patient-records read is written to that
facility's audit log with the officer's subject, so the facility can see who
looked, at which day and for which doctor.

Diagnostics and ward services are facility operations, not patient records:
tests by category, in-house or outsourced and turnaround; beds, cleaning,
kitchen, laundry, equipment and today's roster.

Every read is bounded: a date window, and records come a page at a time.
"""

from __future__ import annotations

import statistics
import uuid
from collections import Counter, defaultdict
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func, null, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Bed, Ward
from app.departments.models import Department
from app.dietary.models import DietOrder, MealService
from app.equipment.models import Equipment
from app.housekeeping.models import HousekeepingTask
from app.laundry.models import LinenBatch
from app.monitor import activity
from app.monitor.service import IST, Area, _in_scope
from app.opd.models import Diagnosis, Encounter, Visit
from app.orders.models import Order, Prescription, PrescriptionItem
from app.pathology.models import LabOrderItem, LabResult
from app.patients.models import Patient
from app.pharmacy.models import PharmacyDispense, PharmacyDispenseItem
from app.queue.models import Roster
from app.radiology.models import RadiologyOrderItem, RadiologyReport
from app.users.models import Facility, User

MAX_RECORD_DAYS = 31
RECORDS_PAGE_SIZE = 50
MAX_DIAGNOSTIC_DAYS = 180
_DONE = {"completed", "released", "verified", "reported", "cancelled"}


def _window(day_from: date, day_to: date, tz: ZoneInfo = IST) -> tuple[datetime, datetime]:
    return (
        datetime.combine(day_from, time.min, tzinfo=tz).astimezone(UTC),
        datetime.combine(day_to + timedelta(days=1), time.min, tzinfo=tz).astimezone(UTC),
    )


def _aware(dt: datetime | None) -> datetime | None:
    if dt is not None and dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt


def _minutes(a: datetime | None, b: datetime | None) -> float | None:
    a, b = _aware(a), _aware(b)
    if a is None or b is None:
        return None
    m = (b - a).total_seconds() / 60
    return round(m, 1) if 0 <= m <= 24 * 60 else None


def _elapsed_minutes(a: datetime | None, b: datetime | None) -> float | None:
    """Elapsed minutes for open operational tasks, including those open >24h."""
    a, b = _aware(a), _aware(b)
    if a is None or b is None:
        return None
    m = (b - a).total_seconds() / 60
    return round(m, 1) if 0 <= m <= 365 * 24 * 60 else None


def _escape_like(raw: str) -> str:
    return raw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _median(values: list[float]) -> float | None:
    return round(statistics.median(values), 1) if values else None


async def facilities_in_area(db: AsyncSession, areas: list[Area], district: str | None,
                             facility_id: uuid.UUID | None) -> dict[uuid.UUID, str]:
    if not areas:
        return {}
    filters = [Facility.is_active.is_(True), _in_scope(areas)]
    if district:
        filters.append(func.lower(func.trim(Facility.district)) == district.strip().lower())
    if facility_id:
        filters.append(Facility.id == facility_id)
    return dict((await db.execute(select(Facility.id, Facility.name).where(*filters).order_by(Facility.name))).all())


# ------------------------------------------------------------------ patient records


async def can_read_patient_names(db: AsyncSession) -> bool:
    """False on the separate control-room server, whose role has no grant on patients."""
    if db.get_bind().dialect.name != "postgresql":
        return True
    return bool((await db.execute(text(
        "SELECT has_column_privilege(current_user, 'patients', 'full_name', 'SELECT')"
    ))).scalar_one())


def _medicine_key(item) -> tuple:
    """What makes two prescribed lines the same medicine to a reader."""
    def norm(value) -> str:
        return " ".join(str(value or "").split()).lower()

    return (norm(item.medicine_name), norm(item.dosage), norm(item.frequency), item.duration_days, norm(item.route))


#: Best outcome first: a medicine entered twice and handed over once was handed over.
_DISPENSE_RANK = {"dispensed": 0, "partially_dispensed": 1}


async def _medicines_by_visit(db: AsyncSession, visits) -> dict[uuid.UUID, list[dict]]:
    """Each visit's medicines, one line per medicine.

    Before the doctor's screen refused it, the same medicine could be entered
    twice on a visit, and the visit then listed and counted it twice (QA
    26 Dec 2026). The prescription keeps every row; this view joins those with
    the same dose, frequency, days and route.
    """
    items = (await db.execute(
        select(Encounter.visit_id, PrescriptionItem)
        .join(Prescription, Prescription.id == PrescriptionItem.prescription_id)
        .join(Encounter, Encounter.id == Prescription.encounter_id)
        .where(Encounter.visit_id.in_(visits))
        .order_by(Prescription.created_at, PrescriptionItem.created_at, PrescriptionItem.id)
    )).all()
    quantity: dict[uuid.UUID, float] = defaultdict(float)
    status: dict[uuid.UUID, str] = {}
    for item_id, dispense_status, qty in (await db.execute(
        select(PharmacyDispenseItem.prescription_item_id, PharmacyDispense.status,
               PharmacyDispenseItem.quantity_dispensed)
        .join(PharmacyDispense, PharmacyDispense.id == PharmacyDispenseItem.dispense_id)
        .join(PrescriptionItem, PrescriptionItem.id == PharmacyDispenseItem.prescription_item_id)
        .join(Prescription, Prescription.id == PrescriptionItem.prescription_id)
        .join(Encounter, Encounter.id == Prescription.encounter_id)
        .where(Encounter.visit_id.in_(visits), PharmacyDispense.is_current.is_(True))
    )).all():
        if qty is not None:
            quantity[item_id] += float(qty)
        if status.get(item_id) != "dispensed":
            status[item_id] = dispense_status

    lines: dict[uuid.UUID, dict[tuple, dict]] = defaultdict(dict)
    for visit_id, item in items:
        item_status = status.get(item.id, "not_dispensed")
        given = quantity.get(item.id) if item.id in status else None
        line = lines[visit_id].get(_medicine_key(item))
        if line is None:
            lines[visit_id][_medicine_key(item)] = {
                "medicine": item.medicine_name, "dosage": item.dosage, "frequency": item.frequency,
                "duration_days": item.duration_days, "route": item.route,
                "dispense_status": item_status, "quantity_dispensed": given,
                "stopped": item.stopped_at is not None,
            }
            continue
        if _DISPENSE_RANK.get(item_status, 2) < _DISPENSE_RANK.get(line["dispense_status"], 2):
            line["dispense_status"] = item_status
        if given is not None:
            line["quantity_dispensed"] = (line["quantity_dispensed"] or 0) + given
    return {
        visit_id: [
            {**line, "quantity_dispensed": None if line["quantity_dispensed"] is None
             else f"{line['quantity_dispensed']:.0f}"}
            for line in found.values()
        ]
        for visit_id, found in lines.items()
    }


async def _range_summary(db: AsyncSession, visits, medicines: dict[uuid.UUID, list[dict]]) -> dict:
    """The cards above the list, over every visit in the range, not the page shown."""
    rows = (await db.execute(
        select(Visit.id, Visit.patient_id, Visit.visit_type, Visit.visit_date).where(Visit.id.in_(visits))
    )).all()
    started = dict((await db.execute(
        select(Encounter.visit_id, func.min(Encounter.started_at))
        .where(Encounter.visit_id.in_(visits), Encounter.started_at.is_not(None))
        .group_by(Encounter.visit_id)
    )).all())
    types = Counter(visit_type for _id, _patient, visit_type, _at in rows)
    waits = [
        wait for visit_id, _patient, visit_type, arrived in rows
        if visit_type == "opd" and (wait := _minutes(arrived, started.get(visit_id))) is not None
    ]

    async def tests(item) -> tuple[int, int, int]:
        """How many, how many sent out, how many still without a result."""
        counted = (await db.execute(
            select(item.processing, item.status, func.count())
            .join(Order, Order.id == item.order_id)
            .join(Encounter, Encounter.id == Order.encounter_id)
            .where(Encounter.visit_id.in_(visits))
            .group_by(item.processing, item.status)
        )).all()
        return (
            sum(n for *_, n in counted),
            sum(n for processing, _status, n in counted if processing == "outsourced"),
            sum(n for _processing, status, n in counted if status not in _DONE),
        )

    labs, labs_out, labs_pending = await tests(LabOrderItem)
    scans, scans_out, scans_pending = await tests(RadiologyOrderItem)
    lines = [line for found in medicines.values() for line in found]
    return {
        "visits": len(rows),
        "patients": len({patient for _id, patient, *_ in rows}),
        "opd": types["opd"], "ipd": types["ipd"], "day_care": types["day_care"], "emergency": types["emergency"],
        "seen": len(started),
        "median_wait_minutes": _median(waits),
        "medicines": len(lines),
        "medicines_dispensed": sum(m["dispense_status"] in _DISPENSE_RANK for m in lines),
        "lab_tests": labs, "imaging": scans, "outsourced": labs_out + scans_out,
        "results_pending": labs_pending + scans_pending,
    }


async def patient_records(
    db: AsyncSession, facility_id: uuid.UUID, *, day_from: date, day_to: date,
    doctor_user_id: uuid.UUID | None = None, query: str | None = None, tz: ZoneInfo = IST,
    page: int = 1, page_size: int = RECORDS_PAGE_SIZE,
) -> dict:
    """One page of visits, newest first, with totals for the whole range.

    The list used to stop at 300 visits and the cards counted only those, so a
    month at a busy hospital read as a third of it (QA 26 Dec 2026).
    """
    start, end = _window(day_from, day_to, tz=tz)
    named = await can_read_patient_names(db)
    filters = [Visit.facility_id == facility_id, Visit.visit_date >= start, Visit.visit_date < end]
    if doctor_user_id:
        filters.append(Visit.id.in_(select(Encounter.visit_id).where(Encounter.provider_user_id == doctor_user_id)))
    in_range = select(Visit.id)
    if named:
        in_range = in_range.join(Patient, Patient.id == Visit.patient_id)
        filters.append(Patient.deleted_at.is_(None))
        if query and query.strip():
            q = f"%{_escape_like(query.strip().lower())}%"
            filters.append(
                func.lower(Patient.full_name).like(q, escape="\\")
                | func.lower(func.coalesce(Patient.uhid, "")).like(q, escape="\\")
            )
    # Not correlated: the totals select from visits too, and must not lend this its rows.
    in_range = in_range.where(*filters).correlate(None)

    if named:
        stmt = (
            select(Visit, Patient.id, Patient.full_name, Patient.uhid, Patient.thid, Patient.age_years, Patient.sex,
                   Department.name, Department.name_hi)
            .join(Patient, Patient.id == Visit.patient_id)
        )
    else:
        # The separate control-room server's role cannot read patients
        # (infra/control-room/db-role.sql): the same record, masked.
        stmt = select(Visit, Visit.patient_id, null(), null(), null(), null(), null(),
                      Department.name, Department.name_hi)
    rows = (await db.execute(
        stmt.outerjoin(Department, Department.id == Visit.department_id)
        .where(*filters)
        # The id settles visits with the same time, so none is on two pages or on neither.
        .order_by(Visit.visit_date.desc(), Visit.id.desc())
        .offset((page - 1) * page_size).limit(page_size)
    )).all()
    visit_ids = [row[0].id for row in rows]
    medicines = await _medicines_by_visit(db, in_range)
    summary = await _range_summary(db, in_range, medicines)

    encounters: dict[uuid.UUID, list[Encounter]] = defaultdict(list)
    doctor_ids: set[uuid.UUID] = set()
    if visit_ids:
        for enc in (await db.execute(
            select(Encounter).where(Encounter.visit_id.in_(visit_ids)).order_by(Encounter.started_at)
        )).scalars():
            encounters[enc.visit_id].append(enc)
            doctor_ids.add(enc.provider_user_id)
    enc_to_visit = {e.id: vid for vid, encs in encounters.items() for e in encs}
    enc_ids = list(enc_to_visit)
    names = dict((await db.execute(select(User.id, User.full_name).where(User.id.in_(doctor_ids))))
                 .all()) if doctor_ids else {}

    diagnoses: dict[uuid.UUID, list[str]] = defaultdict(list)
    labs: dict[uuid.UUID, list[dict]] = defaultdict(list)
    imaging: dict[uuid.UUID, list[dict]] = defaultdict(list)
    admissions: dict[uuid.UUID, dict] = {}
    if enc_ids:
        for enc_id, text, code in (await db.execute(
            select(Diagnosis.encounter_id, Diagnosis.diagnosis_text, Diagnosis.icd_code)
            .where(Diagnosis.encounter_id.in_(enc_ids)).order_by(Diagnosis.is_primary.desc())
        )).all():
            diagnoses[enc_to_visit[enc_id]].append(f"{text} ({code})" if code else text)

        lab_rows = (await db.execute(
            select(Order.encounter_id, Order.ordered_at, LabOrderItem)
            .join(LabOrderItem, LabOrderItem.order_id == Order.id)
            .where(Order.encounter_id.in_(enc_ids))
        )).all()
        results = {}
        if lab_rows:
            results = dict((await db.execute(
                select(LabResult.lab_order_item_id, LabResult.result_data)
                .where(LabResult.lab_order_item_id.in_([i.id for _e, _t, i in lab_rows]), LabResult.is_current.is_(True))
            )).all())
        for enc_id, ordered_at, item in lab_rows:
            labs[enc_to_visit[enc_id]].append({
                "test": item.test_name, "status": item.status, "processing": item.processing,
                "partner_lab": item.partner_lab, "ordered_at": ordered_at, "result": results.get(item.id),
            })

        rad_rows = (await db.execute(
            select(Order.encounter_id, Order.ordered_at, RadiologyOrderItem)
            .join(RadiologyOrderItem, RadiologyOrderItem.order_id == Order.id)
            .where(Order.encounter_id.in_(enc_ids))
        )).all()
        reports = {}
        if rad_rows:
            reports = {rid: (f, i) for rid, f, i in (await db.execute(
                select(RadiologyReport.radiology_order_item_id, RadiologyReport.findings, RadiologyReport.impression)
                .where(RadiologyReport.radiology_order_item_id.in_([i.id for _e, _t, i in rad_rows]),
                       RadiologyReport.is_current.is_(True))
            )).all()}
        for enc_id, ordered_at, item in rad_rows:
            findings, impression = reports.get(item.id, (None, None))
            imaging[enc_to_visit[enc_id]].append({
                "study": item.scan_type, "modality": item.modality, "status": item.status,
                "processing": item.processing, "partner_lab": item.partner_lab, "ordered_at": ordered_at,
                "findings": findings, "impression": impression,
            })

    if visit_ids:
        for visit_id, status, admitted_at, ward, bed in (await db.execute(
            select(Admission.visit_id, Admission.status, Admission.admitted_at, Ward.name, Bed.bed_number)
            .join(Ward, Ward.id == Admission.ward_id).join(Bed, Bed.id == Admission.bed_id)
            .where(Admission.visit_id.in_(visit_ids))
        )).all():
            admissions[visit_id] = {"status": status, "admitted_at": admitted_at, "ward": ward, "bed": bed}

    records = []
    for visit, patient_id, full_name, uhid, thid, age_years, sex, dept, dept_hi in rows:
        encs = encounters.get(visit.id, [])
        first = encs[0] if encs else None
        wait = _minutes(visit.visit_date, first.started_at) if first and visit.visit_type == "opd" else None
        visit_day = _aware(visit.visit_date).astimezone(tz).date()
        records.append({
            "visit_id": visit.id if named else activity.visit_ref(facility_id, visit_day, visit.id),
            "visit_number": visit.visit_number if named else None,
            "visit_type": visit.visit_type,
            "status": visit.status, "department": dept, "department_hi": dept_hi, "arrived_at": visit.visit_date,
            "seen_at": first.started_at if first else None, "consultation_ended_at": first.ended_at if first else None,
            "wait_minutes": wait,
            "consultation_minutes": _minutes(first.started_at, first.ended_at) if first else None,
            "doctors": sorted({names.get(e.provider_user_id, "?") for e in encs}),
            "chief_complaint": first.chief_complaint if first else None,
            "patient_id": patient_id if named else None,
            "patient_name": full_name if named else activity.patient_ref(facility_id, visit_day, patient_id),
            "patient_uhid": (uhid or thid) if named else None,
            "patient_age_years": age_years if named else None, "patient_sex": sex if named else None,
            "diagnoses": diagnoses.get(visit.id, []), "medicines": medicines.get(visit.id, []),
            "lab_tests": labs.get(visit.id, []), "imaging": imaging.get(visit.id, []),
            "admission": admissions.get(visit.id),
        })

    doc_subs: frozenset[str] = frozenset()
    try:
        from app.users.directory import doctor_subs
        doc_subs = await doctor_subs()
    except Exception:
        doc_subs = frozenset()

    encounter_provider_ids = select(Encounter.provider_user_id).where(Encounter.facility_id == facility_id)
    doc_clause = User.id.in_(encounter_provider_ids)
    if doc_subs:
        doc_clause = doc_clause | User.keycloak_sub.in_(doc_subs)
    else:
        doc_clause = doc_clause | func.lower(func.coalesce(User.full_name, "")).like("dr%")
    doctors = (await db.execute(
        select(User.id, User.full_name).where(
            User.facility_id == facility_id,
            User.is_active.is_(True),
            doc_clause,
        ).order_by(User.full_name)
    )).all()
    return {
        "summary": summary, "records": records, "named": named,
        "total": summary["visits"], "page": page, "page_size": page_size,
        "doctors": [{"id": d_id, "name": name} for d_id, name in doctors],
    }


# ------------------------------------------------------------------ diagnostics


async def diagnostics(db: AsyncSession, facility_ids: dict[uuid.UUID, str], *, day_from: date, day_to: date) -> dict:
    start, end = _window(day_from, day_to)
    ids = list(facility_ids)
    out = {"totals": {}, "by_category": {}, "by_modality": {}, "by_partner": {}, "top_tests": [],
           "facilities": [], "daily": [], "turnaround": {}}
    if not ids:
        return out
    lab = (await db.execute(
        select(Order.facility_id, Order.ordered_at, LabOrderItem.test_name, LabOrderItem.status,
               LabOrderItem.processing, LabOrderItem.partner_lab, LabOrderItem.collected_at,
               func.min(LabResult.created_at))
        .join(LabOrderItem, LabOrderItem.order_id == Order.id)
        .outerjoin(LabResult, LabResult.lab_order_item_id == LabOrderItem.id)
        .where(Order.facility_id.in_(ids), Order.ordered_at >= start, Order.ordered_at < end)
        .group_by(Order.facility_id, Order.ordered_at, LabOrderItem.id)
    )).all()
    rad = (await db.execute(
        select(Order.facility_id, Order.ordered_at, RadiologyOrderItem.scan_type, RadiologyOrderItem.status,
               RadiologyOrderItem.processing, RadiologyOrderItem.partner_lab, RadiologyOrderItem.modality,
               RadiologyOrderItem.scan_completed_at, func.min(RadiologyReport.created_at))
        .join(RadiologyOrderItem, RadiologyOrderItem.order_id == Order.id)
        .outerjoin(RadiologyReport, RadiologyReport.radiology_order_item_id == RadiologyOrderItem.id)
        .where(Order.facility_id.in_(ids), Order.ordered_at >= start, Order.ordered_at < end)
        .group_by(Order.facility_id, Order.ordered_at, RadiologyOrderItem.id)
    )).all()

    per_facility: dict[uuid.UUID, Counter] = defaultdict(Counter)
    daily: dict[date, Counter] = defaultdict(Counter)
    by_modality, by_partner, top = Counter(), Counter(), Counter()
    lab_tat_in, lab_tat_out, rad_tat_in, rad_tat_out = [], [], [], []
    totals = Counter()

    def _hours(a, b):
        a, b = _aware(a), _aware(b)
        if a is None or b is None:
            return None
        h = (b - a).total_seconds() / 3600
        return round(h, 1) if 0 <= h <= 24 * 14 else None

    for fid, ordered_at, name, status, processing, partner, collected, resulted in lab:
        day = _aware(ordered_at).astimezone(IST).date()
        c = per_facility[fid]
        for counter in (c, daily[day], totals):
            counter["pathology"] += 1
            counter["outsourced" if processing == "outsourced" else "in_house"] += 1
            counter["done" if status in _DONE else "pending"] += 1
        top[("pathology", name)] += 1
        if processing == "outsourced":
            by_partner[partner or "?"] += 1
        tat = _hours(collected, resulted)
        if tat is not None:
            (lab_tat_out if processing == "outsourced" else lab_tat_in).append(tat)
    for fid, ordered_at, name, status, processing, partner, modality, scanned, reported in rad:
        day = _aware(ordered_at).astimezone(IST).date()
        c = per_facility[fid]
        for counter in (c, daily[day], totals):
            counter["imaging"] += 1
            counter["outsourced" if processing == "outsourced" else "in_house"] += 1
            counter["done" if status in _DONE else "pending"] += 1
        by_modality[modality] += 1
        top[("imaging", name)] += 1
        if processing == "outsourced":
            by_partner[partner or "?"] += 1
        tat = _hours(scanned, reported)
        if tat is not None:
            (rad_tat_out if processing == "outsourced" else rad_tat_in).append(tat)

    out["totals"] = {k: totals.get(k, 0) for k in ("pathology", "imaging", "in_house", "outsourced", "pending", "done")}
    out["by_category"] = {"pathology": totals.get("pathology", 0), "imaging": totals.get("imaging", 0)}
    out["by_modality"] = dict(by_modality)
    out["by_partner"] = dict(by_partner.most_common())
    out["top_tests"] = [{"category": cat, "name": name, "count": n} for (cat, name), n in top.most_common(15)]
    out["turnaround"] = {
        "lab_in_house_median_hours": _median(lab_tat_in), "lab_outsourced_median_hours": _median(lab_tat_out),
        "imaging_in_house_median_hours": _median(rad_tat_in), "imaging_outsourced_median_hours": _median(rad_tat_out),
    }
    out["facilities"] = [
        {"facility_id": fid, "name": facility_ids[fid], **{k: per_facility[fid].get(k, 0) for k in
                                                          ("pathology", "imaging", "in_house", "outsourced", "pending", "done")}}
        for fid in ids
    ]
    d = day_from
    while d <= day_to:
        c = daily.get(d, Counter())
        out["daily"].append({"day": d, "pathology": c.get("pathology", 0), "imaging": c.get("imaging", 0),
                             "outsourced": c.get("outsourced", 0)})
        d += timedelta(days=1)
    return out


# ------------------------------------------------------------------ ward services


async def services(
    db: AsyncSession, facility_id: uuid.UUID, *, today: date, now: datetime, tz: ZoneInfo = IST
) -> dict:
    day_start, day_end = _window(today, today, tz=tz)
    wards = []
    occupied_beds = set((await db.execute(
        select(Admission.bed_id).join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id == facility_id, Admission.status == "admitted")
    )).scalars())
    by_ward: dict[uuid.UUID, Counter] = defaultdict(Counter)
    ward_names = {}
    for ward_id, ward_name, bed_id, status in (await db.execute(
        select(Ward.id, Ward.name, Bed.id, Bed.status).outerjoin(Bed, Bed.ward_id == Ward.id)
        .where(Ward.facility_id == facility_id, Ward.is_active.is_(True)).order_by(Ward.name)
    )).all():
        ward_names[ward_id] = ward_name
        c = by_ward[ward_id]
        if bed_id is not None:
            c["total"] += 1
            # Occupancy from the admission, not the bed mirror (CLAUDE.md: mirrors drift).
            c["occupied" if bed_id in occupied_beds else status] += 1
    for ward_id, c in by_ward.items():
        usable = max(0, c["total"] - c["maintenance"])
        wards.append({"ward": ward_names[ward_id], "total": c["total"], "usable": usable, "occupied": c["occupied"],
                      "vacant": c["vacant"], "cleaning": c["cleaning"], "maintenance": c["maintenance"],
                      "reserved": c["reserved"]})

    open_tasks = (await db.execute(
        select(HousekeepingTask.task_type, HousekeepingTask.status, HousekeepingTask.priority,
               HousekeepingTask.requested_at, HousekeepingTask.assigned_to_name, Ward.name, Bed.bed_number)
        .join(Ward, Ward.id == HousekeepingTask.ward_id).outerjoin(Bed, Bed.id == HousekeepingTask.bed_id)
        .where(HousekeepingTask.facility_id == facility_id, HousekeepingTask.status.in_(("pending", "in_progress")))
        .order_by(HousekeepingTask.requested_at)
    )).all()
    done_today = (await db.execute(
        select(func.count()).select_from(HousekeepingTask)
        .where(HousekeepingTask.facility_id == facility_id, HousekeepingTask.status == "done",
               HousekeepingTask.completed_at >= day_start, HousekeepingTask.completed_at < day_end)
    )).scalar_one()

    diets = dict((await db.execute(
        select(DietOrder.diet_type, func.count())
        .join(Admission, Admission.id == DietOrder.admission_id)
        .where(
            DietOrder.facility_id == facility_id,
            DietOrder.status == "active",
            Admission.status == "admitted",
        )
        .group_by(DietOrder.diet_type)
    )).all())
    meals = defaultdict(Counter)
    for meal, status, n in (await db.execute(
        select(MealService.meal, MealService.status, func.count())
        .where(MealService.facility_id == facility_id, MealService.service_date == today)
        .group_by(MealService.meal, MealService.status)
    )).all():
        meals[meal][status] = n
    linen = dict((await db.execute(
        select(LinenBatch.status, func.count()).where(LinenBatch.facility_id == facility_id)
        .where(LinenBatch.collected_at >= now - timedelta(days=7)).group_by(LinenBatch.status)
    )).all())
    equipment = [
        {"name": e.name, "category": e.category, "location": e.location, "asset_tag": e.asset_tag,
         "is_critical": e.is_critical, "status": e.status, "status_since": e.status_since, "reason": e.status_reason}
        for e in (await db.execute(
            select(Equipment).where(Equipment.facility_id == facility_id, Equipment.status != "retired")
            .order_by(Equipment.status == "working", Equipment.category, Equipment.name)
        )).scalars()
    ]
    roster = [
        {"department": dept, "staff": name, "designation": designation, "shift": shift, "on_duty": available}
        for dept, name, designation, shift, available in (await db.execute(
            select(Department.name, User.full_name, User.designation, Roster.shift, Roster.is_available)
            .join(Department, Department.id == Roster.department_id).join(User, User.id == Roster.staff_user_id)
            .where(Department.facility_id == facility_id, Roster.roster_date == today)
            .order_by(Department.name, Roster.shift, User.full_name)
        )).all()
    ]
    return {
        "wards": wards,
        "housekeeping": {
            "open": [
                {"task": t, "status": s, "priority": p, "requested_at": r, "assigned_to": a, "ward": w, "bed": b,
                 "waiting_minutes": _elapsed_minutes(r, now)}
                for t, s, p, r, a, w, b in open_tasks
            ],
            "done_today": done_today,
        },
        "kitchen": {"active_diets": diets, "meals_today": {m: dict(c) for m, c in meals.items()}},
        "laundry_last_7_days": linen,
        "equipment": equipment,
        "roster_today": roster,
    }
