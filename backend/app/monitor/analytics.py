"""Control-room analytics: the charts under the board.

The board answers "what is happening now"; this answers "how has it been
going": daily admissions, discharges, bed census and OPD over a window, the
same per facility, what patients are being treated for, who they are by age
and sex, and the pharmacy's stock position.

Unlike the board this reads clinical tables on request, so the window is
bounded (MAX_DAYS) and every query is an aggregate grouped by day or by a
coarse band. Nothing returned names or identifies a patient, and demographic
and diagnosis cells under SMALL_CELL are withheld as None, as the disease
trends are, so a rare case in a small place does not point at a person.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta

from sqlalchemy import and_, case, func, literal, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Bed, Discharge, Ward
from app.departments.models import Department
from app.inventory.models import InventoryBatch, InventoryItem, StockLocation
from app.monitor.models import DiagnosisDailyCount
from app.monitor.service import IST, SMALL_CELL, Area, _in_scope
from app.opd.models import IcdCode, Visit
from app.patients.models import Patient
from app.users.models import Facility

MAX_DAYS = 180
TOP_DIAGNOSES = 10
SHORT_ITEMS = 40
AGE_BANDS = [(0, 4, "0-4"), (5, 14, "5-14"), (15, 29, "15-29"), (30, 44, "30-44"), (45, 59, "45-59"),
             (60, 74, "60-74"), (75, 200, "75+")]
EXPIRY_BUCKETS = [("expired", None, 0), ("0-30 days", 0, 30), ("31-90 days", 31, 90),
                  ("91-180 days", 91, 180), ("181-365 days", 181, 365), ("over a year", 366, None)]


def _cell(n: int) -> int | None:
    return None if 0 < n < SMALL_CELL else n


def _ist_day(column):
    return func.date(func.timezone("Asia/Kolkata", column))


@dataclass
class Analytics:
    start: date
    end: date
    facilities: list[dict] = field(default_factory=list)
    daily: list[dict] = field(default_factory=list)
    top_diagnoses: list[dict] = field(default_factory=list)
    age_sex: list[dict] = field(default_factory=list)
    departments: list[dict] = field(default_factory=list)
    wards: list[dict] = field(default_factory=list)
    pharmacy: dict = field(default_factory=dict)
    totals: dict = field(default_factory=dict)


async def analytics(
    db: AsyncSession, areas: list[Area], *, today: date, days: int, district: str | None = None,
    facility_id: uuid.UUID | None = None,
) -> Analytics:
    days = max(7, min(days, MAX_DAYS))
    start = today - timedelta(days=days - 1)
    out = Analytics(start=start, end=today)
    if not areas:
        return out
    filters = [Facility.is_active.is_(True), _in_scope(areas)]
    if district:
        filters.append(func.lower(func.trim(Facility.district)) == district.strip().lower())
    if facility_id:
        filters.append(Facility.id == facility_id)
    facilities = (await db.execute(select(Facility.id, Facility.name).where(*filters).order_by(Facility.name))).all()
    ids = [f.id for f in facilities]
    if not ids:
        return out

    window_start = datetime.combine(start, time.min, tzinfo=IST).astimezone(UTC)
    window_end = datetime.combine(today + timedelta(days=1), time.min, tzinfo=IST).astimezone(UTC)

    # --- daily series -----------------------------------------------------------
    adm_day = _ist_day(Admission.admitted_at)
    admissions = dict((await db.execute(
        select(adm_day, func.count(Admission.id))
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id.in_(ids), Admission.admitted_at >= window_start, Admission.admitted_at < window_end)
        .group_by(adm_day)
    )).all())
    dis_day = _ist_day(Discharge.discharged_at)
    discharges = dict((await db.execute(
        select(dis_day, func.count(Discharge.id))
        .join(Admission, Admission.id == Discharge.admission_id)
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id.in_(ids), Discharge.discharged_at >= window_start, Discharge.discharged_at < window_end)
        .group_by(dis_day)
    )).all())
    visit_day = _ist_day(Visit.visit_date)
    opd = dict((await db.execute(
        select(visit_day, func.count(Visit.id))
        .where(Visit.facility_id.in_(ids), Visit.visit_type == "opd", Visit.visit_date >= window_start,
               Visit.visit_date < window_end)
        .group_by(visit_day)
    )).all())
    emergency = dict((await db.execute(
        select(visit_day, func.count(Visit.id))
        .where(Visit.facility_id.in_(ids), Visit.visit_type == "emergency", Visit.visit_date >= window_start,
               Visit.visit_date < window_end)
        .group_by(visit_day)
    )).all())

    # Census at the end of each day: admitted by then, not yet out. One row per
    # stay that overlaps the window, then a running count in Python.
    stays = (await db.execute(
        select(Admission.admitted_at, Discharge.discharged_at)
        .join(Ward, Ward.id == Admission.ward_id)
        .outerjoin(Discharge, Discharge.admission_id == Admission.id)
        .where(
            Ward.facility_id.in_(ids),
            Admission.admitted_at < window_end,
            or_(Discharge.discharged_at.is_(None), Discharge.discharged_at >= window_start),
            # An admission closed without a discharge row (transfer out, data
            # repair) is not someone still in a bed.
            or_(Admission.status == "admitted", Discharge.id.isnot(None)),
        )
    )).all()
    beds_total = int((await db.execute(
        select(func.count(Bed.id)).join(Ward, Ward.id == Bed.ward_id)
        .where(Ward.facility_id.in_(ids), Ward.is_active.is_(True), Bed.status != "maintenance")
    )).scalar_one() or 0)
    day = start
    while day <= today:
        end_of_day = datetime.combine(day + timedelta(days=1), time.min, tzinfo=IST).astimezone(UTC)
        census = sum(1 for a, d in stays if a < end_of_day and (d is None or d >= end_of_day))
        out.daily.append({
            "day": day.isoformat(),
            "admissions": int(admissions.get(day, 0)),
            "discharges": int(discharges.get(day, 0)),
            "opd_visits": int(opd.get(day, 0)),
            "emergency_visits": int(emergency.get(day, 0)),
            "census": census,
            "occupancy_percent": round(100 * census / beds_total) if beds_total else None,
        })
        day += timedelta(days=1)

    # --- per facility -----------------------------------------------------------
    los_days = func.extract("epoch", Discharge.discharged_at - Admission.admitted_at) / 86400.0
    admissions_by_facility = dict((await db.execute(
        select(Ward.facility_id, func.count(Admission.id))
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id.in_(ids), Admission.admitted_at >= window_start, Admission.admitted_at < window_end)
        .group_by(Ward.facility_id)
    )).all())
    # Discharges and average stay are counted by DISCHARGE date, the same rule
    # as the summary card. Counting only patients also admitted in the window
    # showed 275 here against 325 on the card and left long stays (admitted
    # before the window) out of the average (QA Dec 2026).
    discharge_stats = {
        row.facility_id: row for row in (await db.execute(
            select(
                Ward.facility_id,
                func.count(Discharge.id).label("discharges"),
                func.avg(los_days).label("alos"),
            )
            .select_from(Discharge)
            .join(Admission, Admission.id == Discharge.admission_id)
            .join(Ward, Ward.id == Admission.ward_id)
            .where(Ward.facility_id.in_(ids), Discharge.discharged_at >= window_start,
                   Discharge.discharged_at < window_end)
            .group_by(Ward.facility_id)
        )).all()
    }
    opd_by_facility = dict((await db.execute(
        select(Visit.facility_id, func.count(Visit.id))
        .where(Visit.facility_id.in_(ids), Visit.visit_type == "opd", Visit.visit_date >= window_start,
               Visit.visit_date < window_end)
        .group_by(Visit.facility_id)
    )).all())
    admitted_now = dict((await db.execute(
        select(Ward.facility_id, func.count(Admission.id))
        .join(Ward, Ward.id == Admission.ward_id)
        .where(Ward.facility_id.in_(ids), Admission.status == "admitted")
        .group_by(Ward.facility_id)
    )).all())
    beds_by_facility = dict((await db.execute(
        select(Ward.facility_id, func.count(Bed.id)).join(Ward, Ward.id == Bed.ward_id)
        .where(Ward.facility_id.in_(ids), Ward.is_active.is_(True), Bed.status != "maintenance")
        .group_by(Ward.facility_id)
    )).all())
    for f in facilities:
        row = discharge_stats.get(f.id)
        beds = int(beds_by_facility.get(f.id, 0))
        now_in = int(admitted_now.get(f.id, 0))
        out.facilities.append({
            "facility_id": str(f.id),
            "name": f.name,
            "admissions": int(admissions_by_facility.get(f.id, 0)),
            "discharges": int(row.discharges) if row else 0,
            "average_stay_days": round(float(row.alos), 1) if row and row.alos is not None else None,
            "opd_visits": int(opd_by_facility.get(f.id, 0)),
            "admitted_now": now_in,
            "beds_total": beds,
            "occupancy_percent": round(100 * now_in / beds) if beds else None,
        })

    # --- wards now ----------------------------------------------------------------
    occupied = (
        select(Admission.ward_id, func.count(Admission.id).label("n"))
        .where(Admission.status == "admitted").group_by(Admission.ward_id).subquery()
    )
    ward_rows = (await db.execute(
        select(Facility.name, Ward.name, func.count(Bed.id), func.coalesce(func.max(occupied.c.n), 0))
        .join(Ward, Ward.facility_id == Facility.id)
        .join(Bed, Bed.ward_id == Ward.id)
        .outerjoin(occupied, occupied.c.ward_id == Ward.id)
        .where(Facility.id.in_(ids), Ward.is_active.is_(True), Bed.status != "maintenance")
        .group_by(Facility.name, Ward.id, Ward.name)
        .order_by(Facility.name, Ward.name)
    )).all()
    out.wards = [{"facility": fn, "ward": wn, "beds": int(b), "occupied": int(o)} for fn, wn, b, o in ward_rows]

    # --- what patients are treated for ---------------------------------------------
    total = func.sum(DiagnosisDailyCount.patients)
    dx_rows = (await db.execute(
        select(DiagnosisDailyCount.icd_code, func.max(IcdCode.title), total)
        .outerjoin(IcdCode, and_(IcdCode.version == DiagnosisDailyCount.icd_version,
                                 IcdCode.code == DiagnosisDailyCount.icd_code))
        .where(DiagnosisDailyCount.facility_id.in_(ids), DiagnosisDailyCount.day >= start,
               DiagnosisDailyCount.day <= today)
        .group_by(DiagnosisDailyCount.icd_code)
        .order_by(total.desc(), DiagnosisDailyCount.icd_code)
        .limit(TOP_DIAGNOSES)
    )).all()
    out.top_diagnoses = [{"icd_code": c, "title": t, "patients": _cell(int(n))} for c, t, n in dx_rows]

    # --- who: distinct patients seen in the window, by age band and sex --------------
    # literal_execute renders the labels inline, so SELECT and GROUP BY are the
    # same expression to PostgreSQL rather than two differently-bound ones.
    band = case(*[(Patient.age_years.between(lo, hi), literal(label, literal_execute=True))
                  for lo, hi, label in AGE_BANDS], else_=literal("unknown", literal_execute=True))
    seen = (
        select(Visit.patient_id).where(Visit.facility_id.in_(ids), Visit.visit_date >= window_start,
                                       Visit.visit_date < window_end).distinct().subquery()
    )
    demo = (await db.execute(
        select(band, Patient.sex, func.count(Patient.id))
        .join(seen, seen.c.patient_id == Patient.id)
        .group_by(band, Patient.sex)
    )).all()
    grid: dict[str, dict[str, int]] = {label: {"male": 0, "female": 0, "other": 0} for *_, label in AGE_BANDS}
    for label, sex, n in demo:
        if label in grid:
            grid[label]["male" if sex == "male" else "female" if sex == "female" else "other"] += int(n)
    out.age_sex = [{"band": label, **{k: _cell(v) for k, v in counts.items()}} for label, counts in grid.items()]

    # --- departments ----------------------------------------------------------------
    dept_rows = (await db.execute(
        select(Department.name, Visit.visit_type, func.count(Visit.id))
        .outerjoin(Department, Department.id == Visit.department_id)
        .where(Visit.facility_id.in_(ids), Visit.visit_date >= window_start, Visit.visit_date < window_end)
        .group_by(Department.name, Visit.visit_type)
    )).all()
    by_dept: dict[str, dict[str, int]] = {}
    for name, vtype, n in dept_rows:
        name = name or "Unassigned"
        by_dept.setdefault(name, {"opd": 0, "ipd": 0, "other": 0})
        by_dept[name][vtype if vtype in ("opd", "ipd") else "other"] += int(n)
    out.departments = sorted(
        ({"department": k, **v} for k, v in by_dept.items()), key=lambda r: -(r["opd"] + r["ipd"] + r["other"])
    )

    # --- pharmacy -------------------------------------------------------------------
    facility_names = {f.id: f.name for f in facilities}
    out.pharmacy = await _pharmacy(db, ids, today, facility_names)

    out.totals = {
        "admissions": sum(d["admissions"] for d in out.daily),
        "discharges": sum(d["discharges"] for d in out.daily),
        "opd_visits": sum(d["opd_visits"] for d in out.daily),
        "emergency_visits": sum(d["emergency_visits"] for d in out.daily),
        "admitted_now": sum(f["admitted_now"] for f in out.facilities),
        "beds_total": beds_total,
        "average_stay_days": _weighted_alos(out.facilities),
        "patients_seen": sum(sum(v for v in counts.values()) for counts in grid.values()),
    }
    return out


def _weighted_alos(facilities: list[dict]) -> float | None:
    pairs = [(f["average_stay_days"], f["discharges"]) for f in facilities if f["average_stay_days"] is not None]
    weight = sum(n for _, n in pairs)
    return round(sum(a * n for a, n in pairs) / weight, 1) if weight else None


async def _pharmacy(
    db: AsyncSession, facility_ids: list[uuid.UUID], today: date, facility_names: dict[uuid.UUID, str] | None = None
) -> dict:
    usable = case((InventoryBatch.expiry_date >= today,
                   InventoryBatch.quantity - InventoryBatch.reserved_quantity), else_=0)
    batches = (
        select(StockLocation.facility_id, InventoryBatch.item_id, InventoryBatch.quantity,
               InventoryBatch.expiry_date, InventoryBatch.issue_rate_mrp, usable.label("usable"))
        .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id)
        .where(StockLocation.facility_id.in_(facility_ids))
        .subquery()
    )
    per_fac_item = (await db.execute(
        select(batches.c.facility_id, InventoryItem.id, InventoryItem.name, InventoryItem.form,
               InventoryItem.reorder_level, func.sum(batches.c.usable),
               func.sum(batches.c.usable * func.coalesce(batches.c.issue_rate_mrp, 0)))
        .join(batches, batches.c.item_id == InventoryItem.id)
        .where(InventoryItem.is_active.is_(True))
        .group_by(batches.c.facility_id, InventoryItem.id, InventoryItem.name, InventoryItem.form,
                  InventoryItem.reorder_level)
    )).all()
    by_form: dict[str, dict] = {}
    seen_items: set[uuid.UUID] = set()
    below = out_of_stock = 0
    value = 0.0
    short: list[dict] = []
    for _fid, item_id, name, form, reorder, qty, val in per_fac_item:
        qty, val = float(qty or 0), float(val or 0)
        label = (form or "other").replace("_", " ")
        fac_name = (facility_names or {}).get(_fid, "")
        slot = by_form.setdefault(label, {"form": label, "items": 0, "value": 0.0})
        if item_id not in seen_items:
            seen_items.add(item_id)
            slot["items"] += 1
        slot["value"] += val
        value += val
        has_reorder = reorder is not None and float(reorder) > 0
        if qty <= 0 and has_reorder:
            out_of_stock += 1
            short.append({"facility_id": str(_fid), "facility_name": fac_name, "name": name, "form": label,
                          "available": round(qty, 2), "reorder_level": float(reorder), "status": "out"})
        elif has_reorder and qty < float(reorder):
            below += 1
            short.append({"facility_id": str(_fid), "facility_name": fac_name, "name": name, "form": label,
                          "available": round(qty, 2), "reorder_level": float(reorder), "status": "low"})
        elif qty <= 0 and not has_reorder:
            out_of_stock += 1
            short.append({"facility_id": str(_fid), "facility_name": fac_name, "name": name, "form": label,
                          "available": round(qty, 2), "reorder_level": None, "status": "out"})
    expiry = []
    for label, lo, hi in EXPIRY_BUCKETS:
        cond = [batches.c.quantity > 0]
        if lo is None:
            cond.append(batches.c.expiry_date < today)
        else:
            cond.append(batches.c.expiry_date >= today + timedelta(days=lo))
            if hi is not None:
                cond.append(batches.c.expiry_date <= today + timedelta(days=hi))
        n = (await db.execute(select(func.count()).select_from(batches).where(*cond))).scalar_one()
        expiry.append({"bucket": label, "batches": int(n or 0)})
    return {
        "items": len(seen_items),
        "stock_value": round(value, 2),
        "below_reorder": below,
        "out_of_stock": out_of_stock,
        "short_total": below + out_of_stock,
        "by_form": sorted(({**v, "value": round(v["value"], 2)} for v in by_form.values()), key=lambda r: -r["value"]),
        "expiry": expiry,
        # Out of stock first, then the lowest against its reorder level.
        "short_items": sorted(short, key=lambda r: (r["status"] != "out", r["available"] / (r["reorder_level"] or 1),
                                                   r["name"], r["facility_name"]))[:SHORT_ITEMS],
    }
