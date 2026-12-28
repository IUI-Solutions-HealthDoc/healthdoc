"""Control-room operations: doctors' attendance and patient timings.

Attendance here is what the records show, not a biometric punch: a doctor is
*rostered* on a day with a roster row, and *present* on a day their work was
recorded: a consultation started, an order or prescription written, a patient
admitted or discharged, an operation, or a scan reported. Consultations alone
made an emergency doctor look absent on 82 of 83 days, because emergency care
is often recorded as orders and an admission (QA 26 Dec 2026). There is no
separate check-in table, so a doctor who came in and recorded nothing reads as
absent, and the screen says so. Work on a day off counts as an extra day, not
as attendance against the roster.

Patient timings come from the visit and its first consultation: waiting time
is visit registration to the doctor starting, consultation time is start to
end. Both are dropped when a timestamp is missing or the interval is not
plausible (negative, or over a day), rather than read as zero. Length of stay
is admission to discharge.

Like analytics, this reads clinical tables on request inside a bounded window
and returns aggregates. Doctors are named, because their attendance is the
point; patients are never named or counted by person.
"""

from __future__ import annotations

import statistics
import uuid
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.admissions.models import Admission, Discharge, Ward
from app.departments.models import Department
from app.monitor.analytics import MAX_DAYS
from app.monitor.service import IST, Area, _in_scope
from app.opd.models import Encounter, Visit
from app.orders.models import Order, Prescription
from app.ot.models import OtRecord, OtSchedule
from app.queue.models import Roster
from app.radiology.models import RadiologyOrderItem, RadiologyReport
from app.users.models import Facility, User

#: Upper bound on visits read for timings, so a very large area cannot turn one
#: request into a full-table scan held in memory.
MAX_TIMED_VISITS = 100_000
WAIT_BUCKETS = [(0, 15, "under 15 min"), (15, 30, "15-30 min"), (30, 45, "30-45 min"),
                (45, 60, "45-60 min"), (60, 120, "1-2 hours"), (120, None, "over 2 hours")]
STAY_BUCKETS = [(0, 1, "1 day"), (2, 3, "2-3 days"), (4, 7, "4-7 days"), (8, 14, "8-14 days"), (15, None, "15+ days")]
PLAUSIBLE = timedelta(hours=24)


@dataclass
class Operations:
    start: date
    end: date
    today: dict = field(default_factory=dict)
    doctors: list[dict] = field(default_factory=list)
    attendance_daily: list[dict] = field(default_factory=list)
    timings: dict = field(default_factory=dict)


def _ist(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(IST)


def _minutes(delta: timedelta) -> float:
    return delta.total_seconds() / 60


def _median(values: list[float]) -> float | None:
    return round(statistics.median(values), 1) if values else None


def _p90(values: list[float]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return round(ordered[min(len(ordered) - 1, int(0.9 * len(ordered)))], 1)


def _bucket(value: float, buckets) -> str:
    for lo, hi, label in buckets:
        if value >= lo and (hi is None or value < hi):
            return label
    return buckets[-1][2]


async def _recorded_work(
    db: AsyncSession, facility_ids: list[uuid.UUID], start: datetime, end: datetime
) -> list[tuple[uuid.UUID, datetime]]:
    """Who recorded clinical work other than a consultation, and when: the last
    time in each of their hours, so a busy order book does not come back row by row."""
    def last_per_hour(user_col, at_col):
        return (
            select(user_col, func.max(at_col))
            .where(user_col.is_not(None), at_col >= start, at_col < end)
            .group_by(user_col, func.date_trunc("hour", at_col))
        )

    statements = [
        last_per_hour(Order.created_by, Order.ordered_at).where(Order.facility_id.in_(facility_ids)),
        last_per_hour(Prescription.created_by, Prescription.created_at)
        .where(Prescription.facility_id.in_(facility_ids)),
        last_per_hour(Admission.created_by, Admission.admitted_at)
        .join(Ward, Ward.id == Admission.ward_id).where(Ward.facility_id.in_(facility_ids)),
        last_per_hour(Discharge.created_by, Discharge.discharged_at)
        .join(Admission, Admission.id == Discharge.admission_id)
        .join(Ward, Ward.id == Admission.ward_id).where(Ward.facility_id.in_(facility_ids)),
        last_per_hour(RadiologyReport.created_by, RadiologyReport.created_at)
        .join(RadiologyOrderItem, RadiologyOrderItem.id == RadiologyReport.radiology_order_item_id)
        .join(Order, Order.id == RadiologyOrderItem.order_id).where(Order.facility_id.in_(facility_ids)),
        *(
            last_per_hour(member, OtRecord.started_at)
            .join(OtSchedule, OtSchedule.id == OtRecord.ot_schedule_id)
            .where(OtSchedule.facility_id.in_(facility_ids))
            for member in (OtRecord.surgeon_user_id, OtRecord.anesthetist_user_id)
        ),
    ]
    found: list[tuple[uuid.UUID, datetime]] = []
    for statement in statements:
        found.extend((user_id, at) for user_id, at in (await db.execute(statement)).all())
    return found


async def operations(
    db: AsyncSession, areas: list[Area], *, today: date, days: int, district: str | None = None,
    facility_id: uuid.UUID | None = None, now: datetime | None = None,
) -> Operations:
    days = max(7, min(days, MAX_DAYS))
    start = today - timedelta(days=days - 1)
    out = Operations(start=start, end=today)
    if not areas:
        return out
    filters = [Facility.is_active.is_(True), _in_scope(areas)]
    if district:
        filters.append(func.lower(func.trim(Facility.district)) == district.strip().lower())
    if facility_id:
        filters.append(Facility.id == facility_id)
    facilities = dict((await db.execute(select(Facility.id, Facility.name).where(*filters))).all())
    ids = list(facilities)
    if not ids:
        return out

    window_start = datetime.combine(start, time.min, tzinfo=IST).astimezone(UTC)
    window_end = datetime.combine(today + timedelta(days=1), time.min, tzinfo=IST).astimezone(UTC)

    # --- consultations: who saw patients on which day, and how long people waited ----
    rows = (await db.execute(
        select(Visit.id, Visit.visit_type, Visit.visit_date, Visit.facility_id,
               Encounter.provider_user_id, Encounter.started_at, Encounter.ended_at)
        .outerjoin(Encounter, Encounter.visit_id == Visit.id)
        .where(Visit.facility_id.in_(ids), Visit.visit_date >= window_start, Visit.visit_date < window_end)
        .order_by(Visit.visit_date)
        .limit(MAX_TIMED_VISITS)
    )).all()

    # The first consultation per visit is when the patient stopped waiting.
    first: dict[uuid.UUID, tuple] = {}
    for visit_id, vtype, visit_at, fid, provider, started, ended in rows:
        current = first.get(visit_id)
        if current is None or (started is not None and (current[4] is None or started < current[4])):
            first[visit_id] = (vtype, visit_at, fid, provider, started, ended)

    present: dict[uuid.UUID, set[date]] = defaultdict(set)
    seen: Counter[uuid.UUID] = Counter()
    doctor_waits: dict[uuid.UUID, list[float]] = defaultdict(list)
    last_active: dict[uuid.UUID, datetime] = {}
    for visit_id, vtype, visit_at, fid, provider, started, ended in rows:
        if provider is None or started is None:
            continue
        local = _ist(started)
        present[provider].add(local.date())
        last_active[provider] = max(last_active.get(provider, started), started)
    for vtype, visit_at, fid, provider, started, ended in first.values():
        if provider is not None and started is not None:
            seen[provider] += 1

    # Consulting is what makes someone a doctor here; the other records below
    # are also written by nurses and technicians, so they only add working days.
    consult_days = {user_id: set(days_on) for user_id, days_on in present.items()}
    for user_id, at in await _recorded_work(db, ids, window_start, window_end):
        present[user_id].add(_ist(at).date())
        last_active[user_id] = max(last_active.get(user_id, at), at)

    waits: list[float] = []
    consults: list[float] = []
    by_day: dict[date, list[float]] = defaultdict(list)
    by_hour_arrivals: Counter[int] = Counter()
    by_hour_waits: dict[int, list[float]] = defaultdict(list)
    wait_buckets: Counter[str] = Counter()
    still_waiting_today = 0
    opd_visits = 0
    for vtype, visit_at, fid, provider, started, ended in first.values():
        if vtype != "opd":
            continue
        opd_visits += 1
        arrived = _ist(visit_at)
        by_hour_arrivals[arrived.hour] += 1
        if started is None:
            if arrived.date() == today:
                still_waiting_today += 1
            continue
        wait = started - visit_at
        if timedelta(0) <= wait <= PLAUSIBLE:
            minutes = _minutes(wait)
            waits.append(minutes)
            by_day[arrived.date()].append(minutes)
            by_hour_waits[arrived.hour].append(minutes)
            wait_buckets[_bucket(minutes, WAIT_BUCKETS)] += 1
            if provider is not None:
                doctor_waits[provider].append(minutes)
        if ended is not None and timedelta(0) < ended - started <= PLAUSIBLE:
            consults.append(_minutes(ended - started))

    # --- rosters: who was meant to be on duty -----------------------------------------
    roster_rows = (await db.execute(
        select(Roster.staff_user_id, Roster.roster_date, Roster.shift, Department.name)
        .join(Department, Department.id == Roster.department_id)
        .join(User, User.id == Roster.staff_user_id)
        .where(User.facility_id.in_(ids), Roster.roster_date >= start, Roster.roster_date <= today,
               Roster.is_available.is_(True))
    )).all()
    rostered: dict[uuid.UUID, set[date]] = defaultdict(set)
    dept_of: dict[uuid.UUID, Counter[str]] = defaultdict(Counter)
    # Every shift today, not the last one read: a doctor rostered morning AND
    # evening was shown as "evening" only (QA Dec 2026).
    shifts_today: dict[uuid.UUID, set[str]] = defaultdict(set)
    for user_id, day, shift, dept in roster_rows:
        rostered[user_id].add(day)
        dept_of[user_id][dept] += 1
        if day == today and shift:
            shifts_today[user_id].add(shift)
    shift_order = {"morning": 0, "afternoon": 1, "evening": 2, "night": 3}
    shift_today: dict[uuid.UUID, str] = {
        uid: ", ".join(sorted(found, key=lambda s: (shift_order.get(s, 9), s)))
        for uid, found in shifts_today.items()
    }

    # A doctor is anyone who started a consultation in the window, or is rostered
    # and has a medical title. Nurses are rostered too but are counted, not listed.
    people = set(consult_days) | set(rostered)
    users = {
        u.id: u for u in (await db.execute(
            # Only the columns the control-room server's role may read
            # (infra/control-room/db-role.sql): a plain User load asks for
            # mobile and email too, and the whole tab was refused there.
            select(User).options(load_only(
                User.keycloak_sub, User.full_name, User.designation, User.facility_id, raiseload=True))
            .where(User.id.in_(people), User.facility_id.in_(ids))
        )).scalars()
    } if people else {}

    doc_subs: frozenset[str] = frozenset()
    try:
        from app.users.directory import doctor_subs
        doc_subs = await doctor_subs()
    except Exception:
        doc_subs = frozenset()

    def is_doctor(u: User) -> bool:
        if u.id in consult_days:
            return True
        if doc_subs and u.keycloak_sub in doc_subs:
            return True
        title = f"{u.full_name or ''} {u.designation or ''}".lower()
        return title.startswith("dr") or "dr." in title or "consultant" in title or "physician" in title

    doctors = [u for u in users.values() if is_doctor(u)]
    doctor_ids = {u.id for u in doctors}
    for u in sorted(doctors, key=lambda u: u.full_name or ""):
        on_roster = rostered.get(u.id, set())
        worked = present.get(u.id, set())
        attended = on_roster & worked
        extra = worked - on_roster
        out.doctors.append({
            "user_id": str(u.id),
            "name": u.full_name,
            "designation": u.designation,
            "facility": facilities.get(u.facility_id),
            "department": dept_of[u.id].most_common(1)[0][0] if dept_of.get(u.id) else None,
            "rostered_days": len(on_roster),
            "present_days": len(attended),
            "extra_days": len(extra),
            "absent_days": len(on_roster - worked),
            "attendance_percent": round(100 * len(attended) / len(on_roster)) if on_roster else None,
            "patients_seen": int(seen.get(u.id, 0)),
            "patients_per_day": round(seen.get(u.id, 0) / len(consult_days[u.id]), 1) if u.id in consult_days else None,
            "median_wait_minutes": _median(doctor_waits.get(u.id, [])),
            "on_duty_today": today in on_roster,
            "shift_today": shift_today.get(u.id),
            "present_today": today in worked,
            "last_active": _ist(last_active[u.id]).isoformat() if u.id in last_active else None,
        })

    day = start
    while day <= today:
        on = {d for d in doctor_ids if day in rostered.get(d, set())}
        here = {d for d in doctor_ids if day in present.get(d, set())}
        out.attendance_daily.append({
            "day": day.isoformat(),
            "rostered": len(on),
            "present": len(on & here),
            "absent": len(on - here),
            "extra": len(here - on),
            "median_wait_minutes": _median(by_day.get(day, [])),
            "p90_wait_minutes": _p90(by_day.get(day, [])),
        })
        day += timedelta(days=1)

    staff_today = sum(1 for days_on in rostered.values() if today in days_on)
    doctors_on_duty = sum(1 for d in doctor_ids if today in rostered.get(d, set()))
    doctors_present = sum(1 for d in doctor_ids if today in present.get(d, set()) and today in rostered.get(d, set()))
    total_rostered = sum(r["rostered_days"] for r in out.doctors)
    total_present = sum(r["present_days"] for r in out.doctors)
    out.today = {
        "staff_on_roster": staff_today,
        "doctors_on_duty": doctors_on_duty,
        "doctors_present": doctors_present,
        "doctors_not_seen": doctors_on_duty - doctors_present,
        "doctors_listed": len(out.doctors),
        "attendance_percent": round(100 * total_present / total_rostered) if total_rostered else None,
        "as_of": _ist(now or datetime.now(UTC)).isoformat(),
    }

    # --- length of stay ---------------------------------------------------------------
    stays = (await db.execute(
        select(Admission.admitted_at, Discharge.discharged_at)
        .join(Ward, Ward.id == Admission.ward_id)
        .join(Discharge, Discharge.admission_id == Admission.id)
        .where(Ward.facility_id.in_(ids), Discharge.discharged_at >= window_start,
               Discharge.discharged_at < window_end,
               or_(Discharge.discharged_at >= Admission.admitted_at, Admission.admitted_at.is_(None)))
    )).all()
    stay_days = [max(1, (_ist(d).date() - _ist(a).date()).days) for a, d in stays if a and d]
    stay_buckets: Counter[str] = Counter(_bucket(n, STAY_BUCKETS) for n in stay_days)

    out.timings = {
        "opd_visits": opd_visits,
        "timed_visits": len(waits),
        "still_waiting_today": still_waiting_today,
        "median_wait_minutes": _median(waits),
        "p90_wait_minutes": _p90(waits),
        "average_wait_minutes": round(sum(waits) / len(waits), 1) if waits else None,
        "median_consult_minutes": _median(consults),
        "median_stay_days": _median([float(n) for n in stay_days]),
        "wait_distribution": [{"bucket": label, "visits": int(wait_buckets.get(label, 0))}
                              for *_, label in WAIT_BUCKETS],
        "by_hour": [{"hour": h, "label": f"{h:02d}:00", "arrivals": int(by_hour_arrivals.get(h, 0)),
                     "median_wait_minutes": _median(by_hour_waits.get(h, []))}
                    for h in range(24) if by_hour_arrivals.get(h)],
        "stay_distribution": [{"bucket": label, "discharges": int(stay_buckets.get(label, 0))}
                              for *_, label in STAY_BUCKETS],
        "truncated": len(rows) >= MAX_TIMED_VISITS,
    }
    return out
