"""Book the coming days at Shantideep Hospital: appointments, planned admissions, theatre list.

``seed_shantideep_daily`` fills each day only up to now, so tomorrow looked
empty. For each of the next ``--days`` days (default 1, tomorrow) this
GENERATES what a hospital already has on its books the evening before:

* OPD appointments: follow-up reviews booked at the end of a visit five to
  fourteen days earlier, with the same doctor, and fresh bookings by phone or
  at reception; most are confirmed. When the day comes,
  ``seed_shantideep_daily`` brings these patients in near their slot (a few do
  not come and are marked no-show after the clinic closes);
* planned admissions: doctors' "admit" decisions from the day before's OPD for
  elective cases (knee replacement, caesarean section, sugar control,
  angiography), waiting in the "to admit" list until ``seed_shantideep_daily``
  admits them on the morning of the day;
* the operation theatre list: elective surgery for admitted surgical,
  orthopaedic and maternity patients who have not been operated on yet, and
  for the planned admissions that need an operation, in OT-1 and OT-2.

Ids are derived from what they describe, so a rerun adds nothing twice.
Everything here is GENERATED; nothing identifying is printed, only counts.

    python -m scripts.seed_shantideep_upcoming [--days 1] [--dry-run]
"""
from __future__ import annotations

import argparse
import asyncio
import random
import sys
import uuid
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

import app.main  # noqa: F401 -- registers every mapped model for FK resolution
from app.common.db import SessionLocal
from scripts.seed_shantideep import IST, _at, _id
from scripts.seed_shantideep_daily import (
    MAX_APPOINTMENTS,
    Ctx,
    appointment_id,
    load_ctx,
    planned_note,
)

SEED = "shantideep-upcoming-1"

#: Fresh bookings by department, and who can be booked there.
FRESH_DEPARTMENTS = {"GENMED": 40, "ORTHO": 15, "CARDIO": 10, "GENSURG": 10, "OBG": 12, "PAED": 8}
FRESH_NOTES = ["Booked by phone", "Booked at reception", "Booked by phone; reports to bring",
               "Referred by family doctor", "Booked at reception; wants morning slot"]

#: Elective admissions decided in OPD: diagnosis -> (ward, reason, operation or None, minutes)
PLANNED = {
    "M17.1": ("ORTHO", "Total knee replacement", "Total knee replacement", 150),
    "Z34.9": ("MAT", "Elective caesarean section at term", "Elective lower segment caesarean section", 60),
    "E11.9": ("MALE", "Uncontrolled sugars for insulin titration", None, 0),
    "I25.1": ("MALE", "Coronary angiography", None, 0),
}
#: Operations for admitted patients by primary diagnosis: (procedure, minutes)
OPERATIONS = {
    "K35.8": ("Laparoscopic appendicectomy", 60),
    "K80.2": ("Laparoscopic cholecystectomy", 90),
    "K40.9": ("Open inguinal hernioplasty with mesh", 75),
    "N20.0": ("Ureteroscopic lithotripsy with DJ stenting", 60),
    "S72.0": ("Bipolar hemiarthroplasty of hip", 120),
    "S82.2": ("Interlocking nailing of tibia", 105),
    "M17.1": ("Total knee replacement", 150),
    "O82": ("Lower segment caesarean section", 60),
}
THEATRE_FOR_DEPT = {"ORTHO": "OT-2"}  # everything else in OT-1


def _rng(*parts) -> random.Random:
    return random.Random(":".join(str(p) for p in (SEED, *parts)))


def _hhmm(minutes: int) -> str:
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


# =============================================================================== appointments


async def book_appointments(db: AsyncSession, ctx: Ctx, day: date) -> None:
    fid = ctx.facility.id
    day_rng = _rng("appts", day)
    total = day_rng.randint(3, 6) if day.weekday() == 6 else day_rng.randint(18, 28)
    total = min(total, MAX_APPOINTMENTS)

    # Follow-ups: seen five to fourteen days before, by the doctor who will see them again.
    followups = [tuple(r) for r in (await db.execute(text(
        "SELECT DISTINCT ON (v.patient_id) v.id, v.patient_id, v.department_id, e.provider_user_id, e.ended_at"
        " FROM visits v JOIN encounters e ON e.visit_id = v.id"
        " WHERE v.facility_id = :f AND v.visit_type = 'opd' AND v.status = 'completed'"
        " AND v.visit_date >= :a AND v.visit_date < :b AND e.ended_at IS NOT NULL"
        " ORDER BY v.patient_id, v.visit_date DESC"),
        {"f": fid, "a": _at(day - timedelta(days=14), 0), "b": _at(day - timedelta(days=4), 0)})).all()]
    followups.sort(key=lambda r: str(r[0]))
    day_rng.shuffle(followups)
    pool = [tuple(r) for r in (await db.execute(text(
        "SELECT id, sex, age_years FROM patients WHERE facility_id = :f AND deleted_at IS NULL"
        " AND created_at < :s ORDER BY id"), {"f": fid, "s": _at(day - timedelta(days=1), 0)})).all()]

    slot_by_doctor: dict[uuid.UUID, int] = defaultdict(lambda: 9 * 60 + 30)
    used_patients: set[uuid.UUID] = set()
    for pid, doctor, end in (await db.execute(text(
            "SELECT patient_id, doctor_user_id, end_time FROM appointments"
            " WHERE facility_id = :f AND appointment_date = :d AND status <> 'cancelled'"),
            {"f": fid, "d": day})).all():
        used_patients.add(pid)
        if doctor is not None:
            hour, minute = (int(x) for x in end.split(":"))
            slot_by_doctor[doctor] = max(slot_by_doctor[doctor], hour * 60 + minute)  # pr-check: ignore -- slot clock, not a sequence
    n_followup = round(total * 0.7)
    for n in range(1, total + 1):
        r = _rng("appt", day, n)
        aid = appointment_id(day, n)
        if (await db.execute(text("SELECT 1 FROM appointments WHERE id=:i"), {"i": aid})).first():
            continue
        follow_from, booked_at = None, None
        if n <= n_followup and followups:
            visit_id, pid, dept_id, doctor, ended_at = followups.pop()
            if pid in used_patients:
                continue
            follow_from, booked_at = visit_id, ended_at + timedelta(minutes=r.randint(2, 20))
            service, notes = "Follow-up consultation", f"Review after {(day - ended_at.astimezone(IST).date()).days} days"
        else:
            if not pool:
                continue
            pid, sex, age = pool[r.randrange(len(pool))]
            if pid in used_patients:
                continue
            age = age or 30
            choices = {d: w for d, w in FRESH_DEPARTMENTS.items()
                       if (d == "PAED") == (age < 14) and not (d == "OBG" and (sex != "female" or not 18 <= age <= 42))}
            if not choices:
                choices = {"GENMED": 1}
            dept = r.choices(list(choices), list(choices.values()))[0]
            dept_id = ctx.departments.get(dept)
            doctors = ctx.doctors_by_dept.get(dept) or ctx.doctors_by_dept["GENMED"]
            doctor = doctors[r.randrange(len(doctors))]
            back = r.randint(1, 4)
            booked_at = _at(day - timedelta(days=back), r.randint(9, 18), r.choice([0, 10, 20, 30, 40, 50]))
            if booked_at > ctx.now:
                booked_at = ctx.now - timedelta(minutes=r.randint(5, 90))
            service, notes = "Consultation", r.choice(FRESH_NOTES)
        if dept_id is None or doctor is None:
            continue
        start = slot_by_doctor[doctor] + r.choice([0, 0, 15, 15, 30])
        if start > 13 * 60 + 45:
            continue
        slot_by_doctor[doctor] = start + 15
        used_patients.add(pid)
        status = "confirmed" if r.random() < 0.65 else "booked"
        await db.execute(text(
            "INSERT INTO appointments (id, facility_id, patient_id, department_id, doctor_user_id, service_name,"
            " duration_minutes, appointment_date, start_time, end_time, status, is_walk_in, is_teleconsult, notes,"
            " follow_up_from_visit_id, created_by, created_at, updated_at)"
            " VALUES (:i,:f,:p,:d,:doc,:svc,15,:day,:s,:e,:st,false,false,:n,:fu,:c,:t,:t)"
            " ON CONFLICT (id) DO NOTHING"),
            {"i": aid, "f": fid, "p": pid, "d": dept_id, "doc": doctor, "svc": service, "day": day,
             "s": _hhmm(start), "e": _hhmm(start + 15), "st": status, "n": notes, "fu": follow_from,
             "c": ctx.users["rc.ankit.kumar"], "t": booked_at})
        ctx.stats["appointments_booked"] += 1


# =============================================================================== admissions and theatre


async def plan_admissions(db: AsyncSession, ctx: Ctx, day: date) -> list[tuple]:
    """Admit decisions from the day before's OPD; returns those that need an operation."""
    fid = ctx.facility.id
    before = day - timedelta(days=1)
    rows = [tuple(r) for r in (await db.execute(text(
        "SELECT v.id, v.patient_id, e.id, e.provider_user_id, e.ended_at, d.icd_code, p.sex"
        " FROM visits v JOIN encounters e ON e.visit_id = v.id"
        " JOIN diagnoses d ON d.encounter_id = e.id AND d.is_primary"
        " JOIN patients p ON p.id = v.patient_id"
        " WHERE v.facility_id = :f AND v.visit_type = 'opd' AND v.visit_date >= :a AND v.visit_date < :b"
        " AND d.icd_code = ANY(:codes) AND e.ended_at IS NOT NULL AND e.ended_at <= :now ORDER BY v.id"),
        {"f": fid, "a": _at(before, 0), "b": _at(day, 0), "codes": list(PLANNED), "now": ctx.now})).all()]
    note = planned_note(day)
    if (await db.execute(text("SELECT 1 FROM clinical_dispositions WHERE facility_id=:f AND notes=:n LIMIT 1"),
                         {"f": fid, "n": note})).first():
        return []  # already planned on an earlier run
    rng = _rng("admit", day)
    rng.shuffle(rows)
    wanted = rng.randint(2, 5)
    surgical = []
    for visit_id, pid, enc_id, doctor, ended_at, icd, sex in rows[:wanted]:
        ward_key, reason, operation, minutes = PLANNED[icd]
        if ward_key == "MALE" and sex == "female":
            ward_key = "FEMALE"
        dept = {"ORTHO": "ORTHO", "MAT": "OBG"}.get(ward_key, "CARDIO" if icd == "I25.1" else "GENMED")
        added = (await db.execute(text(
            "INSERT INTO clinical_dispositions (id, facility_id, patient_id, visit_id, encounter_id,"
            " disposition_type, priority, recommended_ward_id, recommended_department_id, reason, status, notes,"
            " created_by, created_at, updated_at)"
            " VALUES (:i,:f,:p,:v,:e,'admit','routine',:w,:d,:r,'pending',:n,:u,:t,:t)"
            " ON CONFLICT (id) DO NOTHING RETURNING id"),
            {"i": _id("upcoming-admit", day, visit_id), "f": fid, "p": pid, "v": visit_id, "e": enc_id,
             "w": ctx.wards[ward_key], "d": ctx.departments.get(dept), "r": reason,
             "n": note,
             "u": doctor, "t": ended_at + timedelta(minutes=1)})).first()
        if added:
            ctx.stats["planned_admissions"] += 1
        if operation:
            surgical.append((visit_id, pid, None, operation, minutes, dept, doctor))
    return surgical


async def theatre_list(db: AsyncSession, ctx: Ctx, day: date, planned: list[tuple]) -> None:
    fid = ctx.facility.id
    if (await db.execute(text(
            "SELECT 1 FROM ot_schedules WHERE facility_id=:f AND scheduled_start >= :a AND scheduled_start < :b"
            " LIMIT 1"), {"f": fid, "a": _at(day, 0), "b": _at(day + timedelta(days=1), 0)})).first():
        return  # the day's list is already made
    admitted = [tuple(r) for r in (await db.execute(text(
        "SELECT a.visit_id, a.patient_id, a.id, d.icd_code, w.department_id"
        " FROM admissions a JOIN wards w ON w.id = a.ward_id"
        " JOIN encounters e ON e.visit_id = a.visit_id"
        " JOIN diagnoses d ON d.encounter_id = e.id AND d.is_primary"
        " WHERE w.facility_id = :f AND a.status = 'admitted' AND d.icd_code = ANY(:codes)"
        " AND NOT EXISTS (SELECT 1 FROM ot_schedules o WHERE o.admission_id = a.id)"
        " ORDER BY a.admitted_at, a.id"), {"f": fid, "codes": list(OPERATIONS)})).all()]
    rng = _rng("ot", day)
    cases = []
    seen = set()
    for visit_id, pid, adm_id, icd, dept_id in admitted:
        if adm_id in seen:
            continue
        seen.add(adm_id)
        dept = ctx.dept_code.get(dept_id, "GENSURG")
        doctors = ctx.doctors_by_dept.get(dept) or ctx.doctors_by_dept["GENSURG"]
        procedure, minutes = OPERATIONS[icd]
        cases.append((visit_id, pid, adm_id, procedure, minutes, dept, doctors[0]))
    cases = cases[: rng.randint(3, 5)] + planned
    clock = {"OT-1": 9 * 60, "OT-2": 9 * 60 + 30}
    for visit_id, pid, adm_id, procedure, minutes, dept, surgeon in cases:
        theatre = THEATRE_FOR_DEPT.get(dept, "OT-1")
        start = clock[theatre]
        if start + minutes > 17 * 60:
            continue
        clock[theatre] = start + minutes + 30  # turnover and cleaning
        sid = _id("upcoming-ot", day, visit_id)
        added = (await db.execute(text(
            "INSERT INTO ot_schedules (id, visit_id, patient_id, facility_id, scheduled_start, scheduled_end,"
            " procedure_name, status, theatre_number, admission_id, surgical_safety_confirmed,"
            " created_by, created_at, updated_at)"
            " VALUES (:i,:v,:p,:f,:s,:e,:proc,'scheduled',:th,:a,false,:u,:t,:t) ON CONFLICT (id) DO NOTHING"
            " RETURNING id"),
            {"i": sid, "v": visit_id, "p": pid, "f": fid, "s": _at(day, 0) + timedelta(minutes=start),
             "e": _at(day, 0) + timedelta(minutes=start + minutes), "proc": procedure, "th": theatre,
             "a": adm_id, "u": surgeon, "t": min(ctx.now, _at(day - timedelta(days=1), 16))})).first()
        if added:
            ctx.stats["ot_cases"] += 1


# =============================================================================== main


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--days", type=int, default=1, help="how many days ahead to book (default 1, tomorrow)")
    ap.add_argument("--dry-run", action="store_true", help="do everything, report counts, then roll back")
    args = ap.parse_args()
    now = datetime.now(UTC)
    today = now.astimezone(IST).date()
    async with SessionLocal() as db:
        ctx = await load_ctx(db, now)
        for ahead in range(1, max(1, args.days) + 1):  # pr-check: ignore -- day offsets
            day = today + timedelta(days=ahead)
            await book_appointments(db, ctx, day)
            planned = await plan_admissions(db, ctx, day) if ahead == 1 else []
            await theatre_list(db, ctx, day, planned)
        if args.dry_run:
            await db.rollback()
        else:
            await db.commit()
    print(("DRY RUN (rolled back): " if args.dry_run else "")
          + f"days {today + timedelta(days=1)}..{today + timedelta(days=max(1, args.days))}, "
          + ", ".join(f"{k}={v}" for k, v in sorted(ctx.stats.items())))
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
