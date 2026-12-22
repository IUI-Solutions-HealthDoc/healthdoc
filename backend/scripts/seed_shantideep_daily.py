"""Add each day's patients at Shantideep Hospital, up to the current time.

The hospital's registers end on 26 October and the first import's OPD clinic
ends on the day it ran, so without this the dashboard's "today" is empty. For
every day from the last generated OPD day to today (``--from``/``--to``), this
GENERATES, in the same shape as the register import:

* the OPD clinic: returning patients and new registrations (UHIDs continue the
  SHL-/SHR- series), a queue token per consultation, the doctor's encounter,
  diagnosis and prescription;
* emergency arrivals, about half of whom are admitted;
* admissions with IPD numbers continuing the registers' own series (SHL/MM/YYYY/n,
  SH/ECHS/YY/n, SH/ESIC/YY/n), a bed, admission note, diagnosis, prescription
  and vitals; ward vitals morning and evening for everyone in a bed;
* discharges, longest stays first, so the census stays near the registers'.

Today is generated only up to now. Each event's time is fixed by the day and
its number, so running it again later in the day adds what has happened since
and moves waiting patients on to consultation; nothing is added twice. Run it
every hour or so for a live-looking clinic, then ``seed_shantideep_operations
--days 2`` for the labs, imaging, dispensing and diets of the new patients.

Everything here is GENERATED test data. Names come from the lists below, not
from any register. Nothing identifying is printed; the summary is counts only.

    python -m scripts.seed_shantideep_daily [--from 2026-12-01] [--to 2026-12-01] [--dry-run]
"""
from __future__ import annotations

import argparse
import asyncio
import random
import re
import sys
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

import app.main  # noqa: F401 -- registers every mapped model for FK resolution
from app.common.db import SessionLocal
from app.monitor import service as monitor
from app.users.models import Facility
from scripts.seed_shantideep import (
    FACILITY_CODE,
    IPD_DIAGNOSES,
    IST,
    OPD_DIAGNOSES,
    PAED_DIAGNOSES,
    STAFF,
    WARDS,
    _at,
    _id,
    _opd_weight,
    _prescribe,
    backfill_diagnosis_counts,
)

SEED = "shantideep-daily-1"
MAX_BACKFILL_DAYS = 14

# --- people ------------------------------------------------------------------------
MALE = ["Ramesh", "Suresh", "Mahesh", "Rajendra", "Mukesh", "Rakesh", "Dinesh", "Satish", "Vinod", "Pramod",
        "Ashok", "Rajkumar", "Banwari Lal", "Mohan Lal", "Shyam Sundar", "Girraj", "Hariom", "Bhagwan Das",
        "Kishan", "Gopal", "Govind", "Radheshyam", "Narendra", "Yogesh", "Deepak", "Rahul", "Vikas", "Ankit",
        "Sachin", "Gaurav", "Amit", "Lokesh", "Pawan", "Chandrapal", "Om Prakash", "Jagdish", "Ramvir",
        "Devendra", "Karan", "Bhupendra", "Harish", "Naresh", "Hemant", "Brijesh", "Manoj", "Sunil", "Neeraj",
        "Prem Singh", "Tejveer", "Lakhan Singh", "Shivam", "Vishal", "Sonu", "Tarun", "Nitin", "Ajay"]
FEMALE = ["Sunita", "Geeta", "Kamlesh", "Savitri", "Shanti", "Rekha", "Pooja", "Priyanka", "Neha", "Anita",
          "Seema", "Meena", "Rajkumari", "Kusum", "Rama", "Radha", "Laxmi", "Saroj", "Sushila", "Kiran",
          "Babita", "Suman", "Manju", "Asha", "Usha", "Poonam", "Komal", "Shivani", "Khushboo", "Preeti",
          "Ramvati", "Bhagwati", "Chandravati", "Phoolwati", "Kamla", "Guddi", "Rani", "Sarita", "Mamta",
          "Renu", "Sapna", "Jyoti", "Kanchan", "Hemlata", "Urmila", "Vimla"]
BOYS = ["Aarav", "Vivaan", "Krishna", "Kanha", "Ishaan", "Aditya", "Yash", "Harsh", "Lucky", "Ayush", "Dev",
        "Arjun", "Shubham", "Kartik"]
GIRLS = ["Anshika", "Radhika", "Ananya", "Khushi", "Vanshika", "Priya", "Kavya", "Nandini", "Tanu", "Sakshi",
         "Muskan", "Diya"]
SURNAMES = ["Sharma", "Agrawal", "Chaudhary", "Singh", "Yadav", "Kumar", "Baghel", "Jadon", "Sikarwar", "Kushwaha",
            "Prajapati", "Jatav", "Saini", "Goyal", "Gupta", "Mittal", "Verma", "Tomar", "Rawat", "Pathak",
            "Upadhyay", "Dixit", "Pachauri", "Chaturvedi", "Solanki", "Nishad", "Khan", "Qureshi", "Ansari",
            "Garg", "Bansal", "Thakur", "Pandey", "Kashyap", "Valmiki", "Rajput"]
#: The two registers are the two branches: SHL in Mathura city, SHR in Raya.
PLACES = {
    "SHL": ["Laxmi Nagar", "Krishna Nagar", "Govind Nagar", "Vrindavan", "Gokul", "Mahavan", "Jait",
            "Radha Nagar", "Dampier Nagar", "Masani", "Aurangabad", "Chhatikara", "Baldeo", "Govardhan"],
    "SHR": ["Raya", "Sonai", "Mant", "Surir", "Nauhjheel", "Baldeo", "Bajna", "Sadabad", "Mahavan", "Pachawar",
            "Arua", "Lohai", "Ber", "Kursanda"],
}
EMERGENCY_COMPLAINTS = [
    ("road traffic injury", "ORTHO"), ("chest pain", "CARDIO"), ("high fever with vomiting", "GENMED"),
    ("breathlessness", "GENMED"), ("acute abdominal pain", "GENSURG"), ("fall at home", "ORTHO"),
    ("loss of consciousness", "GENMED"), ("snake bite", "GENMED"), ("labour pains", "OBG"),
    ("poisoning", "GENMED"), ("burns", "GENSURG"), ("fits in a child", "PAED"),
]

# IPD number series, as the registers write them. Weights are the share of each
# series among the registers' last admissions, used when the database has none.
SERIES = {
    "SHL": (re.compile(r"^SHL/\d{2}/\d{4}/(\d+)$"), "SHL", 30),
    "ECHS": (re.compile(r"^SH/ECHS/\d{2}/(\d+)A?$"), "SHR", 35),
    "ESIC": (re.compile(r"^SH/ESIC/\d{2}/(\d+)$"), "SHR", 28),
    "GENERAL": (re.compile(r"^IPD-SHR-"), "SHR", 7),
}
UNIT_FOR_FORM = {"tablet": "TAB", "capsule": "CAP", "injection": "INJ", "syrup": "SYRUP",
                 "ointment": "OINTMENT", "fluid": "FLUID"}
PRIORITY_RANK = {"emergency": 0, "senior_citizen": 3, "pregnant": 4, "follow_up_recall": 5, "normal": 6}


@dataclass
class Ctx:
    facility: Facility
    now: datetime
    departments: dict[str, uuid.UUID] = field(default_factory=dict)
    dept_code: dict[uuid.UUID, str] = field(default_factory=dict)
    wards: dict[str, uuid.UUID] = field(default_factory=dict)
    users: dict[str, uuid.UUID] = field(default_factory=dict)
    doctors_by_dept: dict[str, list[uuid.UUID]] = field(default_factory=lambda: defaultdict(list))
    items: dict[str, tuple[uuid.UUID, str]] = field(default_factory=dict)
    uhid_next: dict[str, int] = field(default_factory=dict)
    ipd_next: dict[str, int] = field(default_factory=dict)
    series_weights: dict[str, int] = field(default_factory=dict)
    stats: dict[str, int] = field(default_factory=lambda: defaultdict(int))


# =============================================================================== context


async def load_ctx(db: AsyncSession, now: datetime) -> Ctx:
    facility = (await db.execute(select(Facility).where(Facility.code == FACILITY_CODE))).scalar_one_or_none()
    if facility is None:
        raise SystemExit("Shantideep Hospital is not set up here; run scripts.seed_shantideep first.")
    ctx = Ctx(facility=facility, now=now)
    fid = facility.id
    for dept_id, code in (await db.execute(text("SELECT id, code FROM departments WHERE facility_id=:f"),
                                           {"f": fid})).all():
        ctx.departments[code], ctx.dept_code[dept_id] = dept_id, code
    ctx.wards = {key: _id("ward", key) for key, *_ in WARDS}
    for username, _n, roles, dept, *_ in STAFF:
        row = (await db.execute(text("SELECT id FROM users WHERE username=:u AND facility_id=:f"),
                                {"u": username, "f": fid})).first()
        if row is None:
            raise SystemExit(f"Staff login {username} is missing; run scripts.seed_shantideep first.")
        ctx.users[username] = row[0]
        if "doctor" in roles:
            ctx.doctors_by_dept[dept].append(row[0])
    for item_id, name, form in (await db.execute(text(
        "SELECT DISTINCT i.id, i.name, i.form FROM inventory_items i JOIN inventory_batches b ON b.item_id = i.id"
        " JOIN stock_locations l ON l.id = b.stock_location_id WHERE l.facility_id = :f"), {"f": fid})).all():
        upper = name.upper()
        unit = UNIT_FOR_FORM.get(form or "") or ("NEB" if upper.startswith("NEB") else "OTHER")
        ctx.items[upper] = (item_id, unit)

    # Next numbers in the registers' own series, read once. The lock serialises
    # runs of this script, the only writer of these series: the desk allocates
    # UHIDs from its own counter in another format, so it cannot take one of these.
    await db.execute(text("SELECT pg_advisory_xact_lock(hashtext('seed_shantideep_daily'))"))
    for prefix in ("SHL", "SHR"):
        top = (await db.execute(text(
            "SELECT max(CAST(substring(uhid FROM '^' || :p || '-([0-9]+)') AS integer)) FROM patients"  # pr-check: ignore
            " WHERE facility_id = :f AND uhid ~ ('^' || :p || '-[0-9]+')"), {"p": prefix, "f": fid})).scalar_one()
        ctx.uhid_next[prefix] = (top or 0) + 1
    numbers = [r[0] for r in (await db.execute(text(
        "SELECT v.visit_number FROM visits v WHERE v.facility_id = :f AND v.visit_type = 'ipd'"),
        {"f": fid})).all()]
    recent = [r[0] for r in (await db.execute(text(
        "SELECT v.visit_number FROM visits v WHERE v.facility_id = :f AND v.visit_type = 'ipd'"
        " ORDER BY v.visit_date DESC LIMIT 200"), {"f": fid})).all()]
    for key, (pattern, _branch, default_weight) in SERIES.items():
        seqs = [int(m.group(1)) for n in numbers if (m := pattern.match(n)) and m.groups()]
        ctx.ipd_next[key] = (max(seqs) if seqs else 0) + 1  # pr-check: ignore -- serialised by the lock above
        share = sum(1 for n in recent if pattern.match(n))
        ctx.series_weights[key] = share or (default_weight if not recent else 1)
    return ctx


# =============================================================================== helpers


def _rng(*parts) -> random.Random:
    return random.Random(":".join(str(p) for p in (SEED, *parts)))


def _person(rng: random.Random, *, sex: str | None = None, child: bool = False,
            min_age: int = 18, max_age: int = 85) -> tuple[str, str, int]:
    sex = sex or rng.choice(["male", "female"])
    if child:
        age = rng.randint(1, 13)
        first = rng.choice(BOYS if sex == "male" else GIRLS)
    else:
        age = min(max_age, max(min_age, int(rng.triangular(min_age, max_age, 42))))
        first = rng.choice(MALE if sex == "male" else FEMALE)
    surname = rng.choice(SURNAMES)
    if sex == "female" and not child and age > 40 and rng.random() < 0.45 and surname not in ("Khan", "Qureshi", "Ansari"):
        return f"{first} Devi", sex, age
    return f"{first} {surname}", sex, age


async def _new_patient(db: AsyncSession, ctx: Ctx, key: tuple, rng: random.Random, branch: str, when: datetime,
                       *, sex: str | None = None, child: bool | None = None,
                       min_age: int = 18, max_age: int = 85) -> tuple[uuid.UUID, str, int, bool]:
    """A new registration; returns (id, sex, age, created). The UHID is the branch's next number."""
    pid = _id("daily-patient", *key)
    row = (await db.execute(text("SELECT sex, age_years FROM patients WHERE id=:i"), {"i": pid})).first()
    if row is not None:
        return pid, row[0], row[1] or 0, False
    if child is None:
        child = rng.random() < 0.14
    name, sex, age = _person(rng, sex=sex, child=child, min_age=min_age, max_age=max_age)
    uhid = f"{branch}-{ctx.uhid_next[branch]:07d}"
    ctx.uhid_next[branch] += 1
    await db.execute(text(
        "INSERT INTO patients (id, uhid, full_name, sex, age_years, is_minor, village_town, district, state_code,"
        " identity_path, identity_status, facility_id, created_by, created_at, updated_at)"
        " VALUES (:i,:u,:n,:s,:a,:minor,:v,'Mathura','UP','demographics_only','identity_unverified',:f,:c,:t,:t)"),
        {"i": pid, "u": uhid, "n": name, "s": sex, "a": age, "minor": age < 18, "v": rng.choice(PLACES[branch]),
         "f": ctx.facility.id, "c": ctx.users["rc.ankit.kumar"], "t": when})
    ctx.stats["new_patients"] += 1
    return pid, sex, age, True


def _branch(rng: random.Random, ctx: Ctx) -> str:
    shl = ctx.series_weights.get("SHL", 30)
    rest = sum(w for k, w in ctx.series_weights.items() if k != "SHL") or 70
    return "SHL" if rng.random() < shl / (shl + rest) else "SHR"


async def _encounter(db: AsyncSession, ctx: Ctx, *, visit_id, patient_id, doctor, seen_at, ended_at, complaint,
                     code, title, plan, kind, keywords, rx_days, inpatient, dx_type="final") -> bool:
    """Doctor's note, diagnosis and prescription; False if the encounter is already there."""
    encounter_id = _id("daily-encounter", visit_id)
    added = (await db.execute(text(
        "INSERT INTO encounters (id, visit_id, provider_user_id, facility_id, encounter_type, chief_complaint,"
        " started_at, ended_at, assessment, plan, note_status, created_by, created_at, updated_at)"
        " VALUES (:i,:v,:p,:f,:et,:cc,:s,:e,:a,:pl,'stored',:p,:s,:s) ON CONFLICT (id) DO NOTHING RETURNING id"),
        {"i": encounter_id, "v": visit_id, "p": doctor, "f": ctx.facility.id, "et": kind,
         "cc": complaint[:1].upper() + complaint[1:], "s": seen_at, "e": ended_at, "a": title, "pl": plan})).first()
    if added is None:
        return False
    await db.execute(text(
        "INSERT INTO diagnoses (id, encounter_id, icd_code, icd_version, diagnosis_text, diagnosis_type,"
        " is_primary, facility_id, created_by, created_at, updated_at)"
        " VALUES (:i,:e,:c,'icd10',:t,:dt,true,:f,:u,:s,:s)"),
        {"i": _id("daily-dx", encounter_id), "e": encounter_id, "c": code, "t": title, "dt": dx_type,
         "f": ctx.facility.id, "u": doctor, "s": seen_at})
    ctx.stats["prescription_items"] += await _prescribe(
        db, ctx, encounter_id=encounter_id, patient_id=patient_id, doctor=doctor, when=seen_at,
        keywords=keywords, rng=_rng("rx", visit_id), days=rx_days, inpatient=inpatient)
    ctx.stats["encounters"] += 1
    return True


async def _queue(db: AsyncSession, ctx: Ctx, dept: str, doctor: uuid.UUID, day: date) -> uuid.UUID:
    queue_id = _id("daily-queue", dept, doctor, day)
    await db.execute(text(
        "INSERT INTO queues (id, facility_id, department_id, doctor_user_id, display_label, service_date, is_open,"
        " created_at, updated_at) VALUES (:i,:f,:d,:u,:l,:day,:open,:t,:t)"
        " ON CONFLICT (department_id, doctor_user_id, service_date) DO NOTHING"),
        {"i": queue_id, "f": ctx.facility.id, "d": ctx.departments[dept], "u": doctor, "l": f"{dept} OPD",
         "day": day, "open": day == ctx.now.astimezone(IST).date(), "t": _at(day, 8, 30)})
    return (await db.execute(text(
        "SELECT id FROM queues WHERE department_id=:d AND doctor_user_id=:u AND service_date=:day"),
        {"d": ctx.departments[dept], "u": doctor, "day": day})).scalar_one()


# =============================================================================== OPD


async def _desk_tokens(db: AsyncSession, select_sql: str, where: str, params: dict) -> int:
    """An aggregate over the queue tokens of visits made in the app, not by these scripts."""
    return (await db.execute(text(
        f"{select_sql} FROM queue_tokens t JOIN queues q ON q.id = t.queue_id JOIN visits v ON v.id = t.visit_id"
        f" WHERE {where} AND v.visit_number NOT LIKE 'OPD-SD-%'"), params)).scalar_one() or 0


async def opd_day(db: AsyncSession, ctx: Ctx, day: date) -> None:
    fid, now = ctx.facility.id, ctx.now
    day_start = _at(day, 0)
    pool = [tuple(r) for r in (await db.execute(text(
        "SELECT id, sex, age_years, uhid FROM patients WHERE facility_id=:f AND deleted_at IS NULL"
        " AND created_at < :s ORDER BY id"), {"f": fid, "s": day_start})).all()]
    day_rng = _rng("opd", day)
    weekday = day.weekday()
    count = day_rng.randint(6, 12) if weekday == 6 else day_rng.randint(30, 54) + (8 if weekday == 0 else 0)
    plans = []
    for n in range(1, count + 1):
        r = _rng("opd", day, n)
        # Morning-heavy, as an OPD is: most arrive between 9 and 1.
        minutes = int(min(max(r.gauss(11.6, 1.9), 8.75), 17.5) * 60)
        plans.append((minutes, n, r, None))
    # Patients booked in advance (scripts.seed_shantideep_upcoming) come in on
    # top of the walk-ins, a little before their slot; about one in eight does not.
    for appt in await _booked_appointments(db, ctx, day):
        r = _rng("opd-appt", day, appt.id)
        if r.random() < 0.12:
            continue
        hour, minute = (int(x) for x in appt.start_time.split(":"))
        minutes = hour * 60 + minute - r.randint(0, 25)
        plans.append((minutes, 100 + appt.n, r, appt))
    plans.sort(key=lambda p: (p[0], p[1]))
    seq_by_queue: dict[uuid.UUID, int] = defaultdict(int)
    token_by_dept: dict[str, int] = defaultdict(int)
    # Tokens the front desk issued in the app the same day come first; this
    # day's generated tokens are numbered after them instead of clashing.
    seq_offset: dict[uuid.UUID, int] = {}
    token_offset: dict[str, int] = {}
    for minutes, n, r, appt in plans:
        arrival = _at(day, 0) + timedelta(minutes=minutes)
        if appt is not None:
            is_new, returning = False, (appt.patient_id, appt.sex, appt.age, appt.uhid)
        else:
            is_new = r.random() < 0.28 or not pool
            returning = None if is_new else pool[r.randrange(len(pool))]
        branch = _branch(r, ctx) if is_new else ("SHL" if (returning[3] or "").startswith("SHL") else "SHR")
        if is_new:
            sex, child, age = r.choice(["male", "female"]), r.random() < 0.14, 25
        else:
            sex, age = returning[1], returning[2] or 0
            child = age < 14
        if child:
            candidates = [d for d in OPD_DIAGNOSES if d[0] in ("J06.9", "R50.9", "K29.7")]
        else:
            candidates = [d for d in OPD_DIAGNOSES
                          if not (d[0] == "Z34.9" and (sex != "female" or not 18 <= age <= 42))]
        code, title, dept, complaint, keywords = r.choices(candidates, [_opd_weight(d[0], day) for d in candidates])[0]
        if child:
            dept, complaint = "PAED", f"{complaint} in a child"
        doctors = ctx.doctors_by_dept.get(dept) or ctx.doctors_by_dept["GENMED"]
        doctor = doctors[r.randrange(len(doctors))]
        if appt is not None:
            code, title, dept, complaint, keywords = appt.diagnosis
            doctor = appt.doctor_id
        wait = r.randint(8, 70)
        consult = r.randint(6, 18)
        seen_at = arrival + timedelta(minutes=wait)
        ended_at = seen_at + timedelta(minutes=consult)
        queue_id = await _queue(db, ctx, dept, doctor, day)
        seq_by_queue[queue_id] += 1
        token_by_dept[dept] += 1
        if queue_id not in seq_offset:
            seq_offset[queue_id] = await _desk_tokens(db, "SELECT coalesce(max(t.sequence), 0)", "t.queue_id = :q",
                                                      {"q": queue_id})
        if dept not in token_offset:
            token_offset[dept] = await _desk_tokens(
                db, "SELECT count(*)", "q.department_id = :d AND q.service_date = :day",
                {"d": ctx.departments[dept], "day": day})
        sequence = seq_by_queue[queue_id] + seq_offset[queue_id]
        token_no = token_by_dept[dept] + token_offset[dept]
        if arrival > now:
            continue

        visit_id = _id("daily-opd", day, n)
        exists = (await db.execute(text("SELECT status FROM visits WHERE id=:i"), {"i": visit_id})).first()
        if exists is None:
            if is_new:
                pid, sex, age, _created = await _new_patient(
                    db, ctx, ("opd", day, n), r, branch, arrival, sex=sex,
                    child=child, min_age=20 if code == "Z34.9" else 18, max_age=38 if code == "Z34.9" else 85)
            else:
                pid, sex, age = returning[0], returning[1], returning[2] or 0
            await db.execute(text(
                "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
                " visit_date, created_by, created_at, updated_at) VALUES (:i,:n,:p,:f,:d,'opd','waiting',:t,:c,:t,:t)"),
                {"i": visit_id, "n": f"OPD-SD-{day:%Y%m%d}-{n:03d}", "p": pid, "f": fid, "d": ctx.departments[dept],
                 "t": arrival, "c": ctx.users["rc.ankit.kumar"]})
            ctx.stats["opd_visits"] += 1
            priority = "senior_citizen" if age >= 60 else ("pregnant" if code == "Z34.9" else
                                                          ("follow_up_recall" if code == "Z09" else "normal"))
            await db.execute(text(
                "INSERT INTO queue_tokens (id, facility_id, queue_id, visit_id, sequence, token_display,"
                " initial_priority, status, priority, priority_rank, created_at, updated_at)"
                " VALUES (:i,:f,:q,:v,:s,:d,:p,'waiting',:p,:r,:t,:t)"),
                {"i": _id("daily-token", visit_id), "f": fid, "q": queue_id, "v": visit_id, "s": sequence,
                 "d": f"{dept}-{token_no:03d}", "p": priority, "r": PRIORITY_RANK[priority], "t": arrival})
            await db.execute(text(
                "INSERT INTO queue_counters (id, department_id, counter_date, last_value, created_at, updated_at)"
                " VALUES (:i,:d,:day,:v,:t,:t) ON CONFLICT (department_id, counter_date)"
                " DO UPDATE SET last_value = GREATEST(queue_counters.last_value, EXCLUDED.last_value)"),
                {"i": _id("daily-counter", dept, day), "d": ctx.departments[dept], "day": day, "v": token_no,
                 "t": arrival})
        else:
            pid = (await db.execute(text("SELECT patient_id FROM visits WHERE id=:i"), {"i": visit_id})).scalar_one()

        # Move the visit on as far as the clock has reached.
        token_id = _id("daily-token", visit_id)
        if appt is not None:
            arrived = await db.execute(text(
                "UPDATE appointments SET status='checked_in', visit_id=:v, token_id=:k, updated_at=:t"
                " WHERE id=:i AND status IN ('booked','confirmed')"),
                {"v": visit_id, "k": token_id, "t": arrival, "i": appt.id})
            ctx.stats["appointments_arrived"] += arrived.rowcount or 0
        if now < seen_at:
            continue
        await _encounter(
            db, ctx, visit_id=visit_id, patient_id=pid, doctor=doctor, seen_at=seen_at, ended_at=ended_at,
            complaint=complaint, code=code, title=title, plan="Medicines as prescribed; review in two weeks.",
            kind="follow_up" if code in ("Z09", "I10", "E11.9", "E03.9", "I25.1") else "consultation",
            keywords=keywords, rx_days=r.choice([5, 7, 14, 30]), inpatient=False)
        if now < ended_at:
            status, token_status = "in_consultation", "in_service"
        elif now < ended_at + timedelta(minutes=25):
            status, token_status = "pharmacy_pending", "completed"
        else:
            status, token_status = "completed", "completed"
        await db.execute(text("UPDATE visits SET status=:s, updated_at=:t WHERE id=:i AND status <> :s"),
                         {"s": status, "t": min(now, ended_at), "i": visit_id})
        if appt is not None and token_status == "completed":
            await db.execute(text("UPDATE appointments SET status='completed', updated_at=:t"
                                  " WHERE id=:i AND status='checked_in'"), {"t": ended_at, "i": appt.id})
        await db.execute(text(
            "UPDATE queue_tokens SET status=:s, called_at=:c, completed_at=:done, updated_at=:c"
            " WHERE id=:i AND status <> :s"),
            {"s": token_status, "c": seen_at - timedelta(minutes=1),
             "done": ended_at if token_status == "completed" else None, "i": token_id})


@dataclass
class BookedAppointment:
    id: uuid.UUID
    n: int
    patient_id: uuid.UUID
    sex: str
    age: int
    uhid: str
    doctor_id: uuid.UUID
    start_time: str
    diagnosis: tuple


#: Most appointments a day can have; their ids are _id("upcoming-appt", day, n).
MAX_APPOINTMENTS = 80


def appointment_id(day: date, n: int) -> uuid.UUID:
    return _id("upcoming-appt", day, n)


async def _booked_appointments(db: AsyncSession, ctx: Ctx, day: date) -> list[BookedAppointment]:
    """This script's own advance bookings for the day, with those that have already arrived."""
    ids = {appointment_id(day, n): n for n in range(1, MAX_APPOINTMENTS + 1)}
    rows = (await db.execute(text(
        "SELECT a.id, a.patient_id, p.sex, p.age_years, p.uhid, a.doctor_user_id, a.department_id, a.start_time,"
        " (SELECT d.icd_code FROM encounters e JOIN diagnoses d ON d.encounter_id = e.id"
        "   WHERE e.visit_id = a.follow_up_from_visit_id AND d.is_primary LIMIT 1)"
        " FROM appointments a JOIN patients p ON p.id = a.patient_id"
        " WHERE a.id = ANY(:ids) AND a.status IN ('booked','confirmed','checked_in','completed')"
        " ORDER BY a.start_time"),
        {"ids": list(ids)})).all()
    by_code = {d[0]: d for d in OPD_DIAGNOSES}
    out = []
    for aid, pid, sex, age, uhid, doctor, dept_id, start, icd in rows:
        dept = ctx.dept_code.get(dept_id, "GENMED")
        dx = by_code.get(icd or "")
        if dx is None or dx[2] != dept:
            dx = next((d for d in OPD_DIAGNOSES if d[2] == dept), None) or by_code["Z09"]
            if dept == "PAED":
                dx = ("Z09", by_code["Z09"][1], "PAED", "review of a child after treatment", by_code["Z09"][4])
        out.append(BookedAppointment(aid, ids[aid], pid, sex, age or 0, uhid or "", doctor, start,
                                     (dx[0], dx[1], dept, dx[3], dx[4])))
    return out


async def move_theatre(db: AsyncSession, ctx: Ctx, day: date) -> None:
    """The day's generated theatre list moves on with the clock: under way, then done with the checklist signed.

    Only cases scripts.seed_shantideep_upcoming made are touched; a case booked in the app is left alone.
    """
    window = {"f": ctx.facility.id, "a": _at(day, 0), "b": _at(day + timedelta(days=1), 0)}
    rows = (await db.execute(text(
        "SELECT id, visit_id FROM ot_schedules WHERE facility_id = :f AND scheduled_start >= :a"
        " AND scheduled_start < :b AND status IN ('scheduled','in_progress')"), window)).all()
    if not rows:
        return
    # A planned case was listed against the OPD visit and later moved to the admission's visit.
    opd_visits = [r[0] for r in (await db.execute(text(
        "SELECT visit_id FROM clinical_dispositions WHERE facility_id = :f AND notes = :n"),
        {"f": ctx.facility.id, "n": planned_note(day)})).all()]
    ours = {_id("upcoming-ot", day, v) for v in [r[1] for r in rows] + opd_visits}
    ids = [r[0] for r in rows if r[0] in ours]
    if not ids:
        return
    params = {"ids": ids, "now": ctx.now}
    await db.execute(text(
        "UPDATE ot_schedules SET status='in_progress', updated_at=scheduled_start,"
        " pre_op_checklist = COALESCE(pre_op_checklist, CAST(:in_progress_checklist AS jsonb))"
        " WHERE id = ANY(:ids)"
        " AND status='scheduled' AND scheduled_start <= :now AND scheduled_end > :now"),
        {**params, "in_progress_checklist": '{"sign_in": true, "time_out": true, "sign_out": false,'
                                            ' "confirmed_by_role": "circulating_nurse", "notes": null}'})
    done = await db.execute(text(
        "UPDATE ot_schedules SET status='completed', surgical_safety_confirmed=true, updated_at=scheduled_end,"
        " pre_op_checklist = CAST(:checklist AS jsonb) WHERE id = ANY(:ids)"
        " AND status IN ('scheduled','in_progress') AND scheduled_end <= :now"),
        {**params, "checklist": '{"sign_in": true, "time_out": true, "sign_out": true,'
                                ' "confirmed_by_role": "circulating_nurse", "notes": null}'})
    ctx.stats["ot_cases_done"] += done.rowcount or 0


async def close_appointments(db: AsyncSession, ctx: Ctx, day: date) -> None:
    """Once the clinic has closed, bookings nobody came for are no-shows."""
    if ctx.now < _at(day, 18):
        return
    ids = [appointment_id(day, n) for n in range(1, MAX_APPOINTMENTS + 1)]
    result = await db.execute(text(
        "UPDATE appointments SET status='no_show', updated_at=:t WHERE id = ANY(:ids)"
        " AND status IN ('booked','confirmed')"), {"t": _at(day, 18), "ids": ids})
    ctx.stats["appointments_no_show"] += result.rowcount or 0


# =============================================================================== IPD


def _ipd_number(ctx: Ctx, series: str, day: date, uhid: str) -> str:
    if series == "GENERAL":
        return f"IPD-{uhid}-ADM-1"
    seq = ctx.ipd_next[series]
    ctx.ipd_next[series] += 1
    if series == "SHL":
        return f"SHL/{day:%m}/{day:%Y}/{seq}"
    return f"SH/{series}/{day:%y}/{seq}"


async def _free_bed(db: AsyncSession, ctx: Ctx, wards: list[str]) -> tuple[str, uuid.UUID] | None:
    for key in wards:
        row = (await db.execute(text(
            "SELECT b.id FROM beds b WHERE b.ward_id=:w AND b.status NOT IN ('maintenance', 'cleaning', 'reserved')"
            " AND NOT EXISTS (SELECT 1 FROM admissions a WHERE a.bed_id=b.id AND a.status='admitted')"
            " ORDER BY b.bed_number LIMIT 1"), {"w": ctx.wards[key]})).first()
        if row is not None:
            return key, row[0]
    return None


async def ipd_day(db: AsyncSession, ctx: Ctx, day: date) -> None:
    fid, now = ctx.facility.id, ctx.now
    day_rng = _rng("ipd", day)
    sunday = day.weekday() == 6
    admissions = day_rng.randint(3, 6) if sunday else day_rng.randint(6, 11)
    walk_ins = day_rng.randint(2, 5)
    pool = [tuple(r) for r in (await db.execute(text(
        "SELECT id, sex, age_years, uhid FROM patients WHERE facility_id=:f AND deleted_at IS NULL"
        " AND created_at < :s ORDER BY id"), {"f": fid, "s": _at(day, 0)})).all()]
    nurse_ids = [ctx.users[u] for u, _n, roles, *_ in STAFF if "nurse" in roles]
    series_keys = list(SERIES)

    # Emergency arrivals that go home after treatment.
    for n in range(1, walk_ins + 1):
        r = _rng("er", day, n)
        arrival = _at(day, 0) + timedelta(minutes=r.randint(0, 24 * 60 - 1))
        if arrival > now:
            continue
        visit_id = _id("daily-er", day, n)
        closes = arrival + timedelta(minutes=r.randint(60, 240))
        status = "completed" if now >= closes else "in_service"
        if (await db.execute(text("SELECT 1 FROM visits WHERE id=:i"), {"i": visit_id})).first() is None:
            pid, _sex, _age, _c = await _new_patient(db, ctx, ("er", day, n), r, _branch(r, ctx), arrival)
            complaint, dept = r.choice(EMERGENCY_COMPLAINTS[:8])
            await db.execute(text(
                "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
                " visit_date, created_by, created_at, updated_at) VALUES (:i,:n,:p,:f,:d,'emergency',:s,:t,:c,:t,:t)"),
                {"i": visit_id, "n": f"ER-SD-{day:%Y%m%d}-{n:02d}", "p": pid, "f": fid,
                 "d": ctx.departments["EMERG"], "s": status, "t": arrival, "c": ctx.users["dr.manoj.yadav"]})
            ctx.stats["emergency_visits"] += 1
        else:
            await db.execute(text("UPDATE visits SET status=:s WHERE id=:i AND status <> :s"),
                             {"s": status, "i": visit_id})

    # Admissions: about half through the emergency, the rest planned or from OPD.
    for n in range(1, admissions + 1):
        r = _rng("adm", day, n)
        admitted_at = _at(day, 0) + timedelta(minutes=int(min(max(r.gauss(15, 4.5), 0.2), 23.9) * 60))
        if admitted_at > now:
            continue
        visit_id = _id("daily-ipd", day, n)
        if (await db.execute(text("SELECT 1 FROM visits WHERE id=:i"), {"i": visit_id})).first() is not None:
            continue
        series = r.choices(series_keys, [ctx.series_weights[k] for k in series_keys])[0]
        branch = SERIES[series][1]
        via_er = r.random() < 0.5
        readmit = [p for p in pool if (p[3] or "").startswith(branch)] if r.random() < 0.2 else []
        if readmit:
            pid, sex, age, uhid = readmit[r.randrange(len(readmit))]
            age = age or 0
        else:
            pid, sex, age, _c = await _new_patient(db, ctx, ("ipd", day, n), r, branch,
                                                  admitted_at - timedelta(minutes=45))
            uhid = (await db.execute(text("SELECT uhid FROM patients WHERE id=:i"), {"i": pid})).scalar_one()
        if age < 14:
            dx = r.choice(PAED_DIAGNOSES)
        else:
            dx = r.choice([d for d in IPD_DIAGNOSES
                           if not (d[2] == "OBG" and (sex != "female" or not 18 <= age <= 42))])
        code, title, dept, hint, complaint, keywords = dx
        general = "FEMALE" if sex == "female" else "MALE"
        bed = await _free_bed(db, ctx, [w for w in (hint, general, *ctx.wards) if w])
        if bed is None:
            ctx.stats["admissions_no_bed"] += 1
            continue
        ward, bed_id = bed
        doctors = ctx.doctors_by_dept.get(dept) or ctx.doctors_by_dept["GENMED"]
        doctor = doctors[r.randrange(len(doctors))]
        if via_er:
            er_id = _id("daily-er-adm", day, n)
            await db.execute(text(
                "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
                " visit_date, created_by, created_at, updated_at)"
                " VALUES (:i,:n,:p,:f,:d,'emergency','completed',:t,:c,:t,:t) ON CONFLICT (id) DO NOTHING"),
                {"i": er_id, "n": f"ER-SD-{day:%Y%m%d}-A{n:02d}", "p": pid, "f": fid, "d": ctx.departments["EMERG"],
                 "t": admitted_at - timedelta(minutes=r.randint(40, 150)), "c": ctx.users["dr.manoj.yadav"]})
            ctx.stats["emergency_visits"] += 1
        number = _ipd_number(ctx, series, day, uhid)
        await db.execute(text(
            "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
            " visit_date, created_by, created_at, updated_at) VALUES (:i,:n,:p,:f,:d,'ipd','in_service',:t,:c,:t,:t)"),
            {"i": visit_id, "n": number, "p": pid, "f": fid, "d": ctx.departments[dept], "t": admitted_at,
             "c": ctx.users["rc.ankit.kumar"]})
        scheme = {"ECHS": "ECHS", "ESIC": "ESIC"}.get(series)
        admission_id = _id("admission", visit_id)
        await db.execute(text(
            "INSERT INTO admissions (id, visit_id, patient_id, ward_id, bed_id, admitted_at, reason, status,"
            " created_by, created_at, updated_at) VALUES (:i,:v,:p,:w,:b,:t,:r,'admitted',:c,:t,:t)"),
            {"i": admission_id, "v": visit_id, "p": pid, "w": ctx.wards[ward], "b": bed_id, "t": admitted_at,
             "r": f"{title} ({scheme})" if scheme else title, "c": doctor})
        await db.execute(text("UPDATE beds SET status='occupied' WHERE id=:b"), {"b": bed_id})
        ctx.stats["admissions"] += 1
        seen_at = admitted_at + timedelta(minutes=r.randint(15, 60))
        if seen_at <= now:
            await _encounter(
                db, ctx, visit_id=visit_id, patient_id=pid, doctor=doctor, seen_at=seen_at,
                ended_at=seen_at + timedelta(minutes=20), complaint=complaint, code=code, title=title,
                plan="Admit, investigate and treat; review daily.", kind="consultation", keywords=keywords,
                rx_days=5, inpatient=True, dx_type="provisional")
        await db.execute(text(
            "INSERT INTO vitals (id, admission_id, patient_id, measured_at, temp_c, pulse_bpm, resp_rate,"
            " bp_systolic, bp_diastolic, spo2_pct, created_by, created_at, updated_at)"
            " VALUES (:i,:a,:p,:t,:temp,:pulse,:rr,:sys,:dia,:spo2,:u,:t,:t) ON CONFLICT (id) DO NOTHING"),
            {"i": _id("daily-vitals", admission_id, "admit"), "a": admission_id, "p": pid,
             "t": admitted_at + timedelta(minutes=10), "temp": Decimal(str(round(r.uniform(36.6, 39.2), 1))),
             "pulse": r.randint(72, 118), "rr": r.randint(14, 24), "sys": r.randint(100, 168),
             "dia": r.randint(62, 98), "spo2": r.randint(91, 99), "u": r.choice(nurse_ids)})

    await admit_planned(db, ctx, day, nurse_ids)
    await discharge_day(db, ctx, day, day_rng.randint(4, 6) if sunday else day_rng.randint(7, 11))
    await ward_vitals(db, ctx, day, nurse_ids)


def planned_note(day: date) -> str:
    """The note on a doctor's admit decision made for ``day`` by scripts.seed_shantideep_upcoming."""
    return f"Planned admission on {day:%d %b %Y}, morning. Report fasting with old reports."


#: OPD diagnosis of a planned admission -> the IPD diagnosis it is admitted under.
PLANNED_IPD_CODE = {"M17.1": "M17.1", "Z34.9": "O82", "E11.9": "E11.6"}
ANGIOGRAPHY = ("I25.1", "Atherosclerotic heart disease", "CARDIO", None, "admitted for planned coronary angiography",
               ["ECOSPRIN", "ATORVA", "CLOPITAB", "PAN"])


async def admit_planned(db: AsyncSession, ctx: Ctx, day: date, nurse_ids: list[uuid.UUID]) -> None:
    """Patients the doctors booked for admission today arrive in the morning and get their bed."""
    fid, now = ctx.facility.id, ctx.now
    rows = (await db.execute(text(
        "SELECT c.id, c.patient_id, c.visit_id, c.recommended_ward_id, c.created_by, p.uhid, p.sex,"
        " (SELECT d.icd_code FROM diagnoses d WHERE d.encounter_id = c.encounter_id AND d.is_primary LIMIT 1)"
        " FROM clinical_dispositions c JOIN patients p ON p.id = c.patient_id"
        " WHERE c.facility_id = :f AND c.disposition_type = 'admit' AND c.status = 'pending' AND c.notes = :n"
        " ORDER BY c.id"), {"f": fid, "n": planned_note(day)})).all()
    ward_key = {v: k for k, v in ctx.wards.items()}
    by_code = {d[0]: d for d in IPD_DIAGNOSES}
    for disp_id, pid, opd_visit, ward_id, doctor, uhid, sex, opd_code in rows:
        r = _rng("planned", day, disp_id)
        admitted_at = _at(day, 8) + timedelta(minutes=r.randint(0, 100))
        if admitted_at > now:
            continue
        dx = ANGIOGRAPHY if opd_code == "I25.1" else by_code[PLANNED_IPD_CODE.get(opd_code or "", "E11.6")]
        code, title, dept, _hint, complaint, keywords = dx
        if opd_code == "Z34.9":
            complaint = "admitted for planned caesarean section"
        elif opd_code == "M17.1":
            complaint = "admitted for planned knee replacement"
        general = "FEMALE" if sex == "female" else "MALE"
        bed = await _free_bed(db, ctx, [w for w in (ward_key.get(ward_id), general, *ctx.wards) if w])
        if bed is None:
            ctx.stats["admissions_no_bed"] += 1
            continue
        ward, bed_id = bed
        if (uhid or "").startswith("SHL"):
            series = "SHL"
        else:
            shr = [k for k in SERIES if k != "SHL"]
            series = r.choices(shr, [ctx.series_weights[k] for k in shr])[0]
        visit_id = _id("daily-planned-ipd", disp_id)
        await db.execute(text(
            "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
            " visit_date, created_by, created_at, updated_at) VALUES (:i,:n,:p,:f,:d,'ipd','in_service',:t,:c,:t,:t)"),
            {"i": visit_id, "n": _ipd_number(ctx, series, day, uhid or ""), "p": pid, "f": fid,
             "d": ctx.departments[dept], "t": admitted_at, "c": ctx.users["rc.ankit.kumar"]})
        admission_id = _id("admission", visit_id)
        await db.execute(text(
            "INSERT INTO admissions (id, visit_id, patient_id, ward_id, bed_id, admitted_at, reason, status,"
            " created_by, created_at, updated_at) VALUES (:i,:v,:p,:w,:b,:t,:r,'admitted',:c,:t,:t)"),
            {"i": admission_id, "v": visit_id, "p": pid, "w": ctx.wards[ward], "b": bed_id, "t": admitted_at,
             "r": title, "c": doctor})
        await db.execute(text("UPDATE beds SET status='occupied' WHERE id=:b"), {"b": bed_id})
        await db.execute(text(
            "UPDATE clinical_dispositions SET status='admitted', updated_at=:t WHERE id=:i"),
            {"t": admitted_at, "i": disp_id})
        # The theatre list was made against the OPD visit; it now belongs to the admission.
        await db.execute(text(
            "UPDATE ot_schedules SET visit_id=:v, admission_id=:a, updated_at=:t"
            " WHERE visit_id=:opd AND facility_id=:f AND admission_id IS NULL AND status='scheduled'"),
            {"v": visit_id, "a": admission_id, "t": admitted_at, "opd": opd_visit, "f": fid})
        ctx.stats["admissions"] += 1
        ctx.stats["planned_admissions_arrived"] += 1
        seen_at = admitted_at + timedelta(minutes=r.randint(15, 45))
        if seen_at <= now:
            await _encounter(
                db, ctx, visit_id=visit_id, patient_id=pid, doctor=doctor, seen_at=seen_at,
                ended_at=seen_at + timedelta(minutes=20), complaint=complaint, code=code, title=title,
                plan="Planned admission; pre-operative work-up and consent as advised.", kind="consultation",
                keywords=keywords, rx_days=5, inpatient=True, dx_type="provisional")
        await db.execute(text(
            "INSERT INTO vitals (id, admission_id, patient_id, measured_at, temp_c, pulse_bpm, resp_rate,"
            " bp_systolic, bp_diastolic, spo2_pct, created_by, created_at, updated_at)"
            " VALUES (:i,:a,:p,:t,:temp,:pulse,:rr,:sys,:dia,:spo2,:u,:t,:t) ON CONFLICT (id) DO NOTHING"),
            {"i": _id("daily-vitals", admission_id, "admit"), "a": admission_id, "p": pid,
             "t": admitted_at + timedelta(minutes=10), "temp": Decimal(str(round(r.uniform(36.4, 37.4), 1))),
             "pulse": r.randint(68, 96), "rr": r.randint(14, 20), "sys": r.randint(110, 150),
             "dia": r.randint(66, 92), "spo2": r.randint(96, 99), "u": r.choice(nurse_ids)})


async def discharge_day(db: AsyncSession, ctx: Ctx, day: date, target: int) -> None:
    """The longest stays go home first, with some chance in it; ICU and surgery stay longer."""
    now, day_start = ctx.now, _at(day, 0)
    rows = (await db.execute(text(
        "SELECT a.id, a.visit_id, a.bed_id, a.admitted_at, a.created_by, a.reason, a.status, w.id"
        "  FROM admissions a JOIN wards w ON w.id = a.ward_id LEFT JOIN discharges d ON d.admission_id = a.id"
        " WHERE w.facility_id = :f AND a.admitted_at < :cut"
        "   AND (a.status = 'admitted' OR d.discharged_at >= :s) ORDER BY a.id"),
        {"f": ctx.facility.id, "s": day_start, "cut": day_start - timedelta(hours=36)})).all()
    slow = {ctx.wards["ICU"], ctx.wards["ORTHO"], ctx.wards["SURG"]}

    def score(row) -> float:
        stay = (day_start - row[3]).total_seconds() / 86400
        return _rng("dis", row[0], day).random() * min(stay, 12) / (1.6 if row[7] in slow else 1.0)

    for adm_id, visit_id, bed_id, _admitted, doctor, reason, status, _ward in sorted(rows, key=score, reverse=True)[:target]:
        if status != "admitted":
            continue
        r = _rng("dis", adm_id, day)
        at = _at(day, r.randint(11, 16), r.randint(0, 59))
        if at > now:
            continue
        title = (reason or "the admitting illness").split(" (")[0]
        await db.execute(text(
            "INSERT INTO discharges (id, admission_id, discharged_at, discharge_type, discharge_summary,"
            " follow_up_date, created_by, created_at, updated_at) VALUES (:i,:a,:t,'discharged',:s,:fu,:u,:t,:t)"
            " ON CONFLICT (id) DO NOTHING"),
            {"i": _id("discharge", adm_id), "a": adm_id, "t": at,
             "s": f"Treated for {title.lower()}. Improved and stable at discharge; medicines explained.",
             "fu": day + timedelta(days=7), "u": doctor})
        await db.execute(text("UPDATE admissions SET status='discharged', updated_at=:t WHERE id=:i"),
                         {"t": at, "i": adm_id})
        await db.execute(text("UPDATE visits SET status='discharged', updated_at=:t WHERE id=:i"),
                         {"t": at, "i": visit_id})
        # Stop any active diet orders for discharged admissions so active diets never exceed admitted patients.
        await db.execute(
            text("UPDATE diet_orders SET status='stopped', ended_at=:t, updated_at=:t"
                 " WHERE admission_id=:a AND status='active'"),
            {"t": at, "a": adm_id},
        )
        # The turnover is done by now unless the patient left in the last hour.
        needs_clean = now - at < timedelta(hours=1)
        await db.execute(text("UPDATE beds SET status=:s WHERE id=:b AND status <> 'maintenance'"),
                         {"s": "cleaning" if needs_clean else "vacant", "b": bed_id})
        if needs_clean:
            await db.execute(
                text(
                    "INSERT INTO housekeeping_tasks (id, facility_id, ward_id, bed_id, admission_id,"
                    " task_type, priority, source, status, requested_at, notes, created_at, updated_at)"
                    " VALUES (:i,:f,:w,:b,:a,'bed_turnover','urgent','discharge','pending',:t,"
                    " 'Post-discharge bed turnover',:t,:t)"
                    " ON CONFLICT DO NOTHING"
                ),
                {"i": _id("daily-turnover", adm_id), "f": ctx.facility.id, "w": _ward, "b": bed_id,
                 "a": adm_id, "t": at},
            )
        ctx.stats["discharges"] += 1


async def ward_vitals(db: AsyncSession, ctx: Ctx, day: date, nurse_ids: list[uuid.UUID]) -> None:
    for slot, hour in (("morning", 8), ("evening", 18)):
        at = _at(day, hour)
        if at > ctx.now:
            continue
        rows = (await db.execute(text(
            "SELECT a.id, a.patient_id FROM admissions a JOIN wards w ON w.id = a.ward_id"
            "  LEFT JOIN discharges d ON d.admission_id = a.id"
            " WHERE w.facility_id = :f AND a.admitted_at < :t AND (d.discharged_at IS NULL OR d.discharged_at > :t)"),
            {"f": ctx.facility.id, "t": at})).all()
        for adm_id, pid in rows:
            r = _rng("vitals", adm_id, day, slot)
            done = (await db.execute(text(
                "INSERT INTO vitals (id, admission_id, patient_id, measured_at, temp_c, pulse_bpm, resp_rate,"
                " bp_systolic, bp_diastolic, spo2_pct, created_by, created_at, updated_at)"
                " VALUES (:i,:a,:p,:t,:temp,:pulse,:rr,:sys,:dia,:spo2,:u,:t,:t) ON CONFLICT (id) DO NOTHING"
                " RETURNING id"),
                {"i": _id("daily-vitals", adm_id, day, slot), "a": adm_id, "p": pid,
                 "t": at + timedelta(minutes=r.randint(0, 50)), "temp": Decimal(str(round(r.uniform(36.4, 38.2), 1))),
                 "pulse": r.randint(68, 104), "rr": r.randint(14, 22), "sys": r.randint(104, 150),
                 "dia": r.randint(64, 92), "spo2": r.randint(93, 99), "u": r.choice(nurse_ids)})).first()
            ctx.stats["ward_vitals"] += done is not None


# =============================================================================== main


async def first_day(db: AsyncSession, ctx: Ctx, today: date) -> date:
    last = (await db.execute(text(
        "SELECT max(visit_date) FROM visits WHERE facility_id=:f AND visit_type='opd'"),
        {"f": ctx.facility.id})).scalar_one()
    if last is None:
        return today
    last_day = last.astimezone(IST).date()
    start = last_day if last_day == today else last_day + timedelta(days=1)
    return max(start, today - timedelta(days=MAX_BACKFILL_DAYS))


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from", dest="start", type=date.fromisoformat,
                    help="first day (default: the day after the last generated OPD day, or today)")
    ap.add_argument("--to", dest="end", type=date.fromisoformat, help="last day (default: today)")
    ap.add_argument("--dry-run", action="store_true", help="do everything, report counts, then roll back")
    args = ap.parse_args()
    now = datetime.now(UTC)
    today = now.astimezone(IST).date()
    async with SessionLocal() as db:
        ctx = await load_ctx(db, now)
        fid = ctx.facility.id
        start = args.start or await first_day(db, ctx, today)
        end = min(args.end or today, today)
        day = start
        while day <= end:
            await opd_day(db, ctx, day)
            await close_appointments(db, ctx, day)
            await move_theatre(db, ctx, day)
            await ipd_day(db, ctx, day)
            day += timedelta(days=1)
        if start <= end:
            await backfill_diagnosis_counts(db, ctx.facility, start, end)
            await monitor.capture_facility(db, ctx.facility, now=now)
        if args.dry_run:
            await db.rollback()
        else:
            await db.commit()
    async with SessionLocal() as db:
        census = (await db.execute(text(
            "SELECT count(*) FROM admissions a JOIN wards w ON w.id=a.ward_id"
             " WHERE w.facility_id=:f AND a.status='admitted'"), {"f": fid})).scalar_one()
    print(("DRY RUN (rolled back): " if args.dry_run else "")
          + f"days {start}..{end}, " + ", ".join(f"{k}={v}" for k, v in sorted(ctx.stats.items()))
          + f", admitted_now={census}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
