"""Set up Shantideep Hospital from the hospital's own registers.

WHAT IT READS

* One or more IPD registers (``--patients``, .xlsx): S.No., UHID, Adm #,
  Patient Name, Age, Gender, IPD No., DOA, DOD, Case No., Month, Status.
  Every sheet goes into the one facility.
* The pharmacy's medicine list (``--medicines``, .xlsx): Date, Description,
  Batch No., Exp. (MM/YY), Rate, Qty., Unit.

The files hold patient names and are never committed: pass their paths at run
time. Nothing identifying is printed; the summary is counts only.

WHAT IT CREATES

The facility, its departments, wards and beds, staff logins (Keycloak first,
then the users row, as users/router.create_user does), a district control-room
officer, the pharmacy's stock, and one IPD visit/admission per register row.

The registers carry no clinical detail, so each admission is given a
diagnosis, an admission note and a prescription drawn from the medicine list,
and OPD review visits are generated for the last ``--opd-days`` days. Every
row the registers do not supply is GENERATED: ``--reset`` removes the
facility's clinical rows (patients, visits, admissions, notes, prescriptions,
so the import can be rerun cleanly; stock is brought back to the list by adjustment, and leaves the facility, staff and
Keycloak accounts alone.

Pharmacy quantities are generated too: the list's Qty. column is 1 for almost
every line, which reads as one record per batch, not an on-hand count.

Run inside the backend container:

    python -m scripts.seed_shantideep \
        --patients /tmp/laxmi.xlsx --patients /tmp/raya.xlsx \
        --medicines /tmp/medicines.xlsx --credentials-out /tmp/shantideep-logins.csv
"""
from __future__ import annotations

import argparse
import asyncio
import calendar
import csv
import difflib
import random
import re
import secrets
import string
import sys
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

import httpx
from openpyxl import load_workbook
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

import app.main  # noqa: F401 -- registers every mapped model for FK resolution
from app.common.config import get_settings
from app.common.db import SessionLocal
from app.immunization.service import ensure_catalogue_seeded
from app.inventory.formulary import infer_medicine_metadata
from app.monitor import service as monitor
from app.monitor.models import MonitorScope
from app.users.models import Facility, User
from app.users.service import KeycloakAdmin

IST = ZoneInfo("Asia/Kolkata")
SEED = 20261130
NS = uuid.uuid5(uuid.NAMESPACE_URL, "healthdoc:shantideep")

FACILITY_CODE = "SHANTIDEEP"
FACILITY_NAME = "Shantideep Hospital"
FACILITY_NAME_HI = "शांतिदीप हॉस्पिटल"

# (code, name, name_hi)
DEPARTMENTS = [
    ("GENMED", "General Medicine", "सामान्य चिकित्सा"),
    ("GENSURG", "General Surgery", "सामान्य शल्य चिकित्सा"),
    ("ORTHO", "Orthopaedics", "अस्थि रोग"),
    ("OBG", "Obstetrics & Gynaecology", "प्रसूति एवं स्त्री रोग"),
    ("PAED", "Paediatrics", "बाल रोग"),
    ("CARDIO", "Cardiology", "हृदय रोग"),
    ("ICU", "Critical Care", "गहन चिकित्सा"),
    ("EMERG", "Emergency", "आपातकालीन"),
    ("PHARM", "Pharmacy", "फार्मेसी"),
]

# (key, name, name_hi, department, bed prefix, beds)
WARDS = [
    ("MALE", "Male General Ward", "पुरुष सामान्य वार्ड", "GENMED", "M", 30),
    ("FEMALE", "Female General Ward", "महिला सामान्य वार्ड", "GENMED", "F", 30),
    ("SURG", "Surgical Ward", "शल्य वार्ड", "GENSURG", "S", 15),
    ("ORTHO", "Orthopaedic Ward", "अस्थि वार्ड", "ORTHO", "O", 10),
    ("MAT", "Maternity Ward", "प्रसूति वार्ड", "OBG", "MT", 10),
    ("PAED", "Paediatric Ward", "बाल वार्ड", "PAED", "P", 8),
    ("ICU", "ICU", "आईसीयू", "ICU", "ICU", 10),
]

# (username, full name, roles, department, designation, qualification)
STAFF = [
    ("sd.admin", "Rajesh Agarwal", ["admin"], None, "Hospital Administrator", "MHA"),
    ("dr.rahul.sharma", "Dr. Rahul Sharma", ["doctor", "hod"], "GENMED", "Senior Consultant, Medicine", "MBBS, MD (Medicine)"),
    ("dr.priya.agarwal", "Dr. Priya Agarwal", ["doctor"], "GENMED", "Consultant Physician", "MBBS, MD (Medicine)"),
    ("dr.amit.verma", "Dr. Amit Verma", ["doctor"], "GENSURG", "Consultant Surgeon", "MBBS, MS (General Surgery)"),
    ("dr.sanjay.chaudhary", "Dr. Sanjay Chaudhary", ["doctor"], "ORTHO", "Consultant Orthopaedic Surgeon", "MBBS, MS (Orthopaedics)"),
    ("dr.neha.gupta", "Dr. Neha Gupta", ["doctor"], "OBG", "Consultant Gynaecologist", "MBBS, MS (OBG)"),
    ("dr.anjali.mishra", "Dr. Anjali Mishra", ["doctor"], "PAED", "Consultant Paediatrician", "MBBS, MD (Paediatrics)"),
    ("dr.vikas.saxena", "Dr. Vikas Saxena", ["doctor"], "CARDIO", "Consultant Cardiologist", "MBBS, MD, DM (Cardiology)"),
    ("dr.rohit.tiwari", "Dr. Rohit Tiwari", ["doctor"], "ICU", "Intensivist", "MBBS, MD (Anaesthesia), IDCCM"),
    ("dr.manoj.yadav", "Dr. Manoj Yadav", ["doctor", "emergency"], "EMERG", "Emergency Medical Officer", "MBBS"),
    ("sn.sunita.devi", "Sunita Devi", ["nurse"], "GENMED", "Nursing Superintendent", "B.Sc Nursing"),
    ("sn.pooja.singh", "Pooja Singh", ["nurse"], "GENSURG", "Staff Nurse", "GNM"),
    ("sn.rekha.kumari", "Rekha Kumari", ["nurse"], "OBG", "Staff Nurse", "GNM"),
    ("sn.kavita.sharma", "Kavita Sharma", ["nurse"], "ICU", "ICU Staff Nurse", "B.Sc Nursing"),
    ("ph.deepak.goyal", "Deepak Goyal", ["pharmacist"], "PHARM", "Chief Pharmacist", "B.Pharm"),
    ("rc.ankit.kumar", "Ankit Kumar", ["receptionist"], None, "Front Office Executive", None),
    ("lab.ravi.pal", "Ravi Pal", ["lab_tech"], None, "Lab Technician", "DMLT"),
    ("rad.sachin.kumar", "Sachin Kumar", ["radiology_tech"], None, "Radiographer", "Diploma in Radiography"),
    ("bill.meena.agrawal", "Meena Agrawal", ["billing"], None, "Billing Executive", "B.Com"),
]

MONITOR = ("cmo.mathura", "District Control Room, Mathura")

# --- clinical vocabulary used to fill what the registers do not carry -------------
# (icd10, title, department, ward-hint, kind, chief complaint, medicine keywords)
# kind: "medical" | "surgical" | "ortho" | "obstetric" | "cardiac" | "critical"
IPD_DIAGNOSES = [
    ("A09", "Infectious gastroenteritis and colitis, unspecified", "GENMED", None, "loose motions and vomiting", ["ORS", "ONDANSETRON", "EMESET", "PAN", "RABELOC", "METROGYL", "NS 500", "RL 500", "ENTEROGERMINA"]),
    ("A01.0", "Typhoid fever", "GENMED", None, "high-grade fever for 7 days", ["MONOCEF", "PCM", "DOLO", "PAN", "AZEE", "NS 500"]),
    ("A90", "Dengue fever [classical dengue]", "GENMED", None, "fever with body ache and low platelets", ["PCM", "DOLO", "NS 500", "RL 500", "PAN", "MVI"]),
    ("B54", "Unspecified malaria", "GENMED", None, "fever with chills", ["DOLO", "PCM", "NS 500", "PAN"]),
    ("J18.9", "Pneumonia, unspecified", "GENMED", None, "cough with fever and breathlessness", ["AUGMENTIN", "AZEE", "MONOCEF", "NEB DUOLIN", "NEB BUDECORT", "MUCINAC", "ASCORIL"]),
    ("J44.1", "Chronic obstructive pulmonary disease with acute exacerbation", "GENMED", None, "breathlessness and wheeze", ["NEB DUOLIN", "NEB BUDECORT", "DERIPHYLLIN", "MONTAIR", "AZEE", "MEDROL"]),
    ("N39.0", "Urinary tract infection, site not specified", "GENMED", None, "burning micturition with fever", ["MONUROL", "LEVOFLOX", "MONOCEF", "URISPAS", "ALKASOL", "PCM"]),
    ("E11.6", "Type 2 diabetes mellitus with other specified complications", "GENMED", None, "uncontrolled sugars", ["ACTRAPID", "LANTUS", "GLYCOMET", "JANUMET", "ISTAMET", "AMARYL"]),
    ("I10", "Essential (primary) hypertension", "GENMED", None, "headache with raised blood pressure", ["TELMA", "AMLONG", "AMLOPRES", "CONCOR", "ECOSPRIN"]),
    ("K29.7", "Gastritis, unspecified", "GENMED", None, "pain in upper abdomen", ["PAN", "RABELOC", "SUCRAL", "MUCAINE", "PERINORM"]),
    ("K70.3", "Alcoholic cirrhosis of liver", "GENMED", None, "abdominal distension and jaundice", ["HEPAMERZ", "UDILIV", "RIFAGUT", "LASIX", "DYTOR", "ALBUREL"]),
    ("N18.5", "Chronic kidney disease, stage 5", "GENMED", None, "swelling of feet and reduced urine", ["SEVELAMER", "NEFROSAVE", "DYTOR", "LASIX", "SHELCAL", "VINTOR"]),
    ("I21.9", "Acute myocardial infarction, unspecified", "CARDIO", "ICU", "chest pain radiating to left arm", ["ECOSPRIN", "CLOPITAB", "BRILINTA", "ATORVA", "FONDAZEST", "NTG", "SORBITRATE"]),
    ("I50.9", "Heart failure, unspecified", "CARDIO", None, "breathlessness on lying down", ["LASIX", "DYTOR", "CARDIVAS", "ECOSPRIN", "ATORVA", "IVABRAD"]),
    ("I63.9", "Cerebral infarction, unspecified", "GENMED", "ICU", "sudden weakness of one side", ["ECOSPRIN", "ATORVA", "CLOPITAB", "CERESTIN", "NOOTROPIL", "MANNITOL"]),
    ("A41.9", "Sepsis, unspecified organism", "ICU", "ICU", "fever with low blood pressure", ["MERO", "TAZACT", "NORAD", "NS 500", "PCM", "LINID"]),
    ("K35.8", "Acute appendicitis, other and unspecified", "GENSURG", "SURG", "pain in right lower abdomen", ["MONOCEF", "METROGYL", "PCM", "TRAMADOL", "PAN", "RL 500"]),
    ("K80.2", "Calculus of gallbladder without cholecystitis", "GENSURG", "SURG", "pain in right upper abdomen after meals", ["PAN", "DROTIN", "MONOCEF", "PCM", "UDILIV"]),
    ("K40.9", "Inguinal hernia, without obstruction or gangrene", "GENSURG", "SURG", "swelling in groin", ["MONOCEF", "PCM", "TRAMADOL", "PAN"]),
    ("N20.0", "Calculus of kidney", "GENSURG", "SURG", "colicky flank pain", ["DROTIN", "BUSCOPAN", "URIMAX", "DICLOFENAC", "NEERI", "PAN"]),
    ("S72.0", "Fracture of neck of femur", "ORTHO", "ORTHO", "fall with pain in hip", ["PCM", "TRAMADOL", "SHELCAL", "UPRISE", "FONDAZEST", "MONOCEF"]),
    ("S82.2", "Fracture of shaft of tibia", "ORTHO", "ORTHO", "injury to leg after road accident", ["PCM", "ULTRACET", "SHELCAL", "MONOCEF", "TT"]),
    ("M17.1", "Other primary gonarthrosis", "ORTHO", "ORTHO", "knee pain on walking", ["NUCOXIA", "ZERODOL", "SHELCAL", "UPRISE", "TENDOCARE"]),
    ("O80", "Single spontaneous delivery", "OBG", "MAT", "labour pains at term", ["OROFER", "SHELCAL", "PCM", "MONOCEF"]),
    ("O82", "Single delivery by caesarean section", "OBG", "MAT", "labour pains with previous caesarean", ["MONOCEF", "METROGYL", "PCM", "TRAMADOL", "OROFER", "SHELCAL"]),
    ("D50.9", "Iron deficiency anaemia, unspecified", "GENMED", None, "weakness and breathlessness on exertion", ["FERIUM", "OROFER", "IRONEMIC", "METHYCOBAL"]),
]
PAED_DIAGNOSES = [
    ("A09", "Infectious gastroenteritis and colitis, unspecified", "PAED", "PAED", "loose motions in a child", ["ORS", "ENTEROGERMINA", "REDOTIL", "NS 500"]),
    ("J18.9", "Pneumonia, unspecified", "PAED", "PAED", "cough and fast breathing in a child", ["AUGMENTIN", "AZEE", "NEB ASTHALIN", "NEB BUDECORT", "MONTAIR KID"]),
    ("R56.0", "Febrile convulsions", "PAED", "PAED", "fever with a fit", ["PCM", "LEVIPIL", "NS 500"]),
]
OPD_DIAGNOSES = [
    ("I10", "Essential (primary) hypertension", "GENMED", "BP review", ["TELMA", "AMLONG", "AMLOPRES", "CONCOR"]),
    ("E11.9", "Type 2 diabetes mellitus without complications", "GENMED", "sugar review", ["GLYCOMET", "JANUMET", "ISTAMET", "AMARYL", "GLIMISAVE"]),
    ("J06.9", "Acute upper respiratory infection, unspecified", "GENMED", "cold and cough", ["ALLEGRA", "MONTAIR", "ASCORIL", "AZEE", "DOLO"]),
    ("R50.9", "Fever, unspecified", "GENMED", "fever for 2 days", ["DOLO", "PCM", "PAN"]),
    ("K29.7", "Gastritis, unspecified", "GENMED", "acidity and burning", ["PAN", "RABELOC", "SUCRAL", "MUCAINE"]),
    ("E03.9", "Hypothyroidism, unspecified", "GENMED", "thyroid review", ["THYROX", "ELTROXIN", "THYRONORM"]),
    ("M54.5", "Low back pain", "ORTHO", "back pain", ["ZERODOL", "NUCOXIA", "FLEXON", "SHELCAL"]),
    ("M17.1", "Other primary gonarthrosis", "ORTHO", "knee pain", ["NUCOXIA", "SHELCAL", "UPRISE", "TENDOCARE"]),
    ("Z09", "Follow-up examination after treatment for conditions other than malignant neoplasms", "GENMED", "post-discharge review", ["SHELCAL", "ZINCOVIT", "A TO Z", "PAN"]),
    ("Z34.9", "Supervision of normal pregnancy, unspecified", "OBG", "antenatal check-up", ["OROFER", "SHELCAL", "UPRISE"]),
    ("N39.0", "Urinary tract infection, site not specified", "GENMED", "burning micturition", ["MONUROL", "LEVOFLOX", "ALKASOL", "URISPAS"]),
    ("I25.1", "Atherosclerotic heart disease", "CARDIO", "cardiac review", ["ECOSPRIN", "ATORVA", "ROSUVAS", "CLOPITAB", "MET XL"]),
]
#: How common each OPD complaint is relative to the others; fever and
#: respiratory infection rise through the monsoon and post-monsoon months.
OPD_WEIGHTS = {"I10": 14, "E11.9": 12, "J06.9": 10, "R50.9": 9, "K29.7": 8, "E03.9": 5, "M54.5": 7,
               "M17.1": 6, "Z09": 6, "Z34.9": 4, "N39.0": 5, "I25.1": 4}


def _opd_weight(code: str, day: date) -> float:
    weight = OPD_WEIGHTS.get(code, 5)
    if code in ("R50.9", "J06.9") and day.month in (8, 9, 10):
        weight *= 1.8
    return weight


FREQUENCIES = [("1-0-1", "BD"), ("1-1-1", "TDS"), ("1-0-0", "OD"), ("0-0-1", "HS"), ("SOS", "SOS")]

LAB_TESTS = [("CBC", "Complete Blood Count", "blood"), ("LFT", "Liver Function Test", "blood"),
             ("KFT", "Kidney Function Test", "blood"), ("URINE_RE", "Urine Routine", "urine"),
             ("BLOOD_SUGAR_F", "Blood Sugar (Fasting)", "blood")]


# =============================================================================== reading


@dataclass
class RegisterRow:
    sheet: str
    uhid: str
    adm: str
    name: str
    age: int
    sex: str
    ipd_no: str | None
    admitted_on: date | None
    discharged_on: date | None
    case_no: str | None
    month: date | None
    admitted: bool


@dataclass
class Medicine:
    description: str
    batch: str
    expiry: date
    rate: Decimal
    unit: str


def _blank(value) -> bool:
    return value is None or str(value).strip() in ("", "-", "--")


def _dmy(value) -> date | None:
    if _blank(value):
        return None
    if isinstance(value, datetime):
        return value.date()
    return datetime.strptime(str(value).strip(), "%d/%m/%Y").date()


def read_registers(paths: list[str]) -> list[RegisterRow]:
    out: list[RegisterRow] = []
    for path in paths:
        book = load_workbook(path, read_only=True, data_only=True)
        for sheet in book.worksheets:
            rows = [r for r in sheet.iter_rows(values_only=True) if r and any(c is not None for c in r)]
            if not rows:
                continue
            head = [str(c or "").strip().lower() for c in rows[0]]
            col = {name: i for i, name in enumerate(head)}

            def get(r, name, col=col):
                i = col.get(name)
                return r[i] if i is not None and i < len(r) else None

            for r in rows[1:]:
                if _blank(get(r, "uhid")) or _blank(get(r, "patient name")):
                    continue
                out.append(RegisterRow(
                    sheet=sheet.title.split()[0].upper(),
                    uhid=str(get(r, "uhid")).strip(),
                    adm=str(get(r, "adm #") or "ADM-1").strip(),
                    name=" ".join(str(get(r, "patient name")).split()).title(),
                    age=int(float(get(r, "age") or 0)),
                    sex={"male": "male", "female": "female"}.get(str(get(r, "gender") or "").strip().lower(), "unknown"),
                    ipd_no=None if _blank(get(r, "ipd no.")) else str(get(r, "ipd no.")).strip(),
                    admitted_on=_dmy(get(r, "doa")),
                    discharged_on=_dmy(get(r, "dod")),
                    case_no=None if _blank(get(r, "case no.")) else str(get(r, "case no.")).strip(),
                    month=_dmy(get(r, "month")),
                    admitted=str(get(r, "status") or "").strip().lower() == "admitted",
                ))
    return out


def read_medicines(path: str) -> list[Medicine]:
    sheet = load_workbook(path, read_only=True, data_only=True).worksheets[0]
    rows = [r for r in sheet.iter_rows(values_only=True) if r and any(c is not None for c in r)]
    head = [str(c or "").strip().lower() for c in rows[0]]
    col = {name: i for i, name in enumerate(head)}
    out = []
    for r in rows[1:]:
        desc = r[col["description"]]
        if _blank(desc):
            continue
        batch = r[col["batch no."]]
        if isinstance(batch, float) and batch.is_integer():
            batch = int(batch)
        month, year = str(r[col["exp."]]).strip().split("/")
        year_full = 2000 + int(year) if len(year) == 2 else int(year)
        expiry = date(year_full, int(month), calendar.monthrange(year_full, int(month))[1])
        out.append(Medicine(
            description=" ".join(str(desc).split()),
            batch=str(batch).strip() if not _blank(batch) else "NA",
            expiry=expiry,
            rate=Decimal(str(r[col["rate"]] or 0)).quantize(Decimal("0.01")),
            unit=str(r[col["unit"]] or "OTHER").strip().upper(),
        ))
    return out


# =============================================================================== helpers


def _id(*parts) -> uuid.UUID:
    return uuid.uuid5(NS, ":".join(str(p) for p in parts))


def _password() -> str:
    """Meets the production realm policy: length, upper, lower, digit, special."""
    pool = string.ascii_letters + string.digits
    core = "".join(secrets.choice(pool) for _ in range(12))
    return (secrets.choice(string.ascii_uppercase) + secrets.choice(string.ascii_lowercase)
            + secrets.choice(string.digits) + secrets.choice("@#$%&*!") + core)


def _at(day: date, hour: int, minute: int = 0) -> datetime:
    return datetime.combine(day, time(hour, minute), tzinfo=IST).astimezone(UTC)


FORM_FOR_UNIT = {
    "TAB": ("tablet", "medicine"), "CAP": ("capsule", "medicine"), "INJ": ("injection", "medicine"),
    "SYRUP": ("syrup", "medicine"), "OINTMENT": ("ointment", "medicine"), "FLUID": ("fluid", "medicine"),
    "NEB": (None, "medicine"), "SACHET": (None, "medicine"), "SPRAY": (None, "medicine"),
    "EYE DROP": (None, "medicine"), "RESP": (None, "medicine"),
    "SYRINGE": ("consumable", "consumable"), "OTHER": ("consumable", "consumable"),
}
# (min, max) on-hand units by form; reorder level is a fraction of a typical holding.
# The list's Rate is per pack (strip, vial, bottle), so these are packs.
QTY_RANGE = {"tablet": (10, 150), "capsule": (10, 100), "injection": (5, 60), "syrup": (3, 40),
             "ointment": (2, 25), "fluid": (20, 200), "consumable": (5, 100), None: (3, 40)}


async def _existing_keycloak_sub(admin: KeycloakAdmin, username: str) -> str | None:
    async with httpx.AsyncClient(timeout=10) as client:
        token = await admin._token(client)  # noqa: SLF001 -- same admin session the create uses
        resp = await client.get(
            f"{admin.base}/admin/realms/{admin.realm}/users",
            params={"username": username, "exact": "true"},
            headers={"Authorization": f"Bearer {token}"},
        )
        resp.raise_for_status()
        rows = resp.json()
        return rows[0]["id"] if rows else None


# =============================================================================== setup


@dataclass
class Context:
    facility: Facility
    departments: dict[str, uuid.UUID] = field(default_factory=dict)
    wards: dict[str, uuid.UUID] = field(default_factory=dict)
    beds: dict[str, list[uuid.UUID]] = field(default_factory=dict)
    users: dict[str, uuid.UUID] = field(default_factory=dict)
    doctors_by_dept: dict[str, list[uuid.UUID]] = field(default_factory=lambda: defaultdict(list))
    items: dict[str, tuple[uuid.UUID, str]] = field(default_factory=dict)  # description -> (item id, unit)


async def ensure_facility(db: AsyncSession, state: str, district: str) -> Facility:
    facility = (await db.execute(select(Facility).where(Facility.code == FACILITY_CODE))).scalar_one_or_none()
    if facility is None:
        facility = Facility(id=_id("facility"), code=FACILITY_CODE, name=FACILITY_NAME, state_code=state,
                            timezone="Asia/Kolkata", is_active=True)
        db.add(facility)
    facility.name, facility.name_hi = FACILITY_NAME, FACILITY_NAME_HI
    facility.state_code, facility.district = state, district
    facility.facility_type, facility.ownership = "hospital", "private"
    facility.publish_availability = True
    facility.publish_pharmacy_stock = True
    await db.flush()
    return facility


async def ensure_structure(db: AsyncSession, ctx: Context) -> None:
    fid = ctx.facility.id
    for code, name, name_hi in DEPARTMENTS:
        row = (await db.execute(text("SELECT id FROM departments WHERE facility_id=:f AND code=:c"),
                                {"f": fid, "c": code})).first()
        if row is None:
            dept_id = _id("dept", code)
            await db.execute(text("INSERT INTO departments (id, name, name_hi, code, facility_id) VALUES (:i,:n,:h,:c,:f)"),
                             {"i": dept_id, "n": name, "h": name_hi, "c": code, "f": fid})
        else:
            dept_id = row[0]
        ctx.departments[code] = dept_id
    ward_rules = {
        "MALE": ("general", 15, None, "male"),
        "FEMALE": ("general", 15, None, "female"),
        "SURG": ("surgical", None, None, "any"),
        "ORTHO": ("orthopaedic", None, None, "any"),
        "MAT": ("maternity", 12, None, "female"),
        "PAED": ("paediatric", 0, 14, "any"),
        "ICU": ("icu", None, None, "any"),
    }
    for key, name, name_hi, dept, prefix, count in WARDS:
        ward_id = _id("ward", key)
        w_type, min_age, max_age, allowed_sex = ward_rules.get(key, (None, None, None, None))
        await db.execute(text(
            "INSERT INTO wards (id, name, name_hi, department_id, facility_id, ward_type, min_age_years, max_age_years, allowed_sex)"
            " VALUES (:i,:n,:h,:d,:f,:wt,:mina,:maxa,:sex)"
            " ON CONFLICT (id) DO UPDATE SET"
            " department_id=COALESCE(wards.department_id, EXCLUDED.department_id),"
            " ward_type=COALESCE(wards.ward_type, EXCLUDED.ward_type),"
            " min_age_years=COALESCE(wards.min_age_years, EXCLUDED.min_age_years),"
            " max_age_years=COALESCE(wards.max_age_years, EXCLUDED.max_age_years),"
            " allowed_sex=COALESCE(wards.allowed_sex, EXCLUDED.allowed_sex)"),
            {"i": ward_id, "n": name, "h": name_hi, "d": ctx.departments[dept], "f": fid,
             "wt": w_type, "mina": min_age, "maxa": max_age, "sex": allowed_sex})
        ctx.wards[key] = ward_id
        ctx.beds[key] = []
        for n in range(1, count + 1):
            bed_id = _id("bed", key, n)
            await db.execute(text(
                "INSERT INTO beds (id, ward_id, bed_number, status) VALUES (:i,:w,:b,'vacant')"
                " ON CONFLICT (id) DO NOTHING"), {"i": bed_id, "w": ward_id, "b": f"{prefix}-{n:02d}"})
            ctx.beds[key].append(bed_id)
    for loc_key, loc_name, loc_type, dept_key in (
        ("pharmacy", "Main Pharmacy", "pharmacy", "PHARM"),
        ("central_store", "Central Medical Store", "central_store", "PHARM"),
        ("icu_store", "ICU Ward Store", "ward_store", "ICU"),
    ):
        await db.execute(text(
            "INSERT INTO stock_locations (id, name, location_type, department_id, facility_id)"
            " VALUES (:i,:n,:t,:d,:f) ON CONFLICT (id) DO NOTHING"),
            {"i": _id(loc_key), "n": loc_name, "t": loc_type, "d": ctx.departments[dept_key], "f": fid})


async def ensure_staff(db: AsyncSession, ctx: Context, credentials: list[dict], *, keycloak: bool) -> None:
    admin = KeycloakAdmin() if keycloak else None
    for username, full_name, roles, dept, designation, qualification in STAFF:
        user = (await db.execute(select(User).where(User.username == username))).scalar_one_or_none()
        if user is None:
            if admin is None:
                raise SystemExit("Staff accounts are missing and --no-keycloak was given; refusing to "
                                 "write users rows with no login behind them.")
            password = _password()
            sub = await _existing_keycloak_sub(admin, username)
            if sub is None:
                sub = await admin.create_user(username=username, full_name=full_name,
                                              email=None, temporary_password=password, roles=roles)
                credentials.append({"username": username, "name": full_name, "roles": "+".join(roles),
                                    "temporary_password": password})
            else:
                credentials.append({"username": username, "name": full_name, "roles": "+".join(roles),
                                    "temporary_password": "(existing Keycloak account, unchanged)"})
            user = User(id=_id("user", username), keycloak_sub=sub, username=username, full_name=full_name,
                        facility_id=ctx.facility.id, is_active=True)
            db.add(user)
        if user.facility_id != ctx.facility.id:
            raise SystemExit(f"Username {username} already belongs to another facility; not reusing it.")
        user.full_name, user.designation, user.qualification = full_name, designation, qualification
        user.department_id = ctx.departments.get(dept) if dept else None
        user.employee_id = f"SD{STAFF.index(next(s for s in STAFF if s[0] == username)) + 1:03d}"
        await db.flush()
        ctx.users[username] = user.id
        if "doctor" in roles:
            ctx.doctors_by_dept[dept].append(user.id)


async def ensure_monitor(db: AsyncSession, credentials: list[dict], state: str, district: str, *, keycloak: bool) -> None:
    username, full_name = MONITOR
    existing = (await db.execute(select(MonitorScope).where(MonitorScope.username == username))).scalars().first()
    if existing is not None:
        return
    if not keycloak:
        return
    admin = KeycloakAdmin(realm=get_settings().keycloak_monitor_realm)
    password = _password()
    sub = await _existing_keycloak_sub(admin, username)
    if sub is None:
        sub = await admin.create_user(username=username, full_name=full_name, email=None,
                                      temporary_password=password, roles=["monitor"])
        credentials.append({"username": username, "name": full_name, "roles": "monitor",
                            "temporary_password": password})
    db.add(MonitorScope(id=uuid.uuid4(), keycloak_sub=sub, username=username, state_code=state,
                        district=district, granted_by_sub="seed_shantideep"))
    await db.flush()


async def ensure_rosters(db: AsyncSession, ctx: Context, today: date, days: int) -> int:
    made = 0
    clinical = [s for s in STAFF if s[3] and ("doctor" in s[2] or "nurse" in s[2])]
    for offset in range(-days, 31):
        day = today + timedelta(days=offset)
        for i, (username, _n, roles, dept, *_rest) in enumerate(clinical):
            # One weekly day off per person, staggered, so the roster is not a flat line.
            if (day.toordinal() + i) % 7 == 0:
                continue
            shift = "night" if "nurse" in roles and (day.toordinal() + i) % 3 == 0 else "morning"
            result = await db.execute(text(
                "INSERT INTO rosters (id, staff_user_id, department_id, shift, roster_date, is_available)"
                " VALUES (:i,:u,:d,:s,:r,true) ON CONFLICT (id) DO NOTHING"),
                {"i": _id("roster", username, day), "u": ctx.users[username], "d": ctx.departments[dept],
                 "s": shift, "r": day})
            made += result.rowcount or 0
    return made


# =============================================================================== pharmacy


async def load_pharmacy(db: AsyncSession, ctx: Context, medicines: list[Medicine], rng: random.Random) -> dict:
    location = _id("pharmacy")
    pharmacist = ctx.users["ph.deepak.goyal"]
    counts = {"items": 0, "batches": 0}
    for med in medicines:
        form, item_type = FORM_FOR_UNIT.get(med.unit, (None, "medicine"))
        generic_name, strength, ingredient_code = (
            infer_medicine_metadata(med.description) if item_type == "medicine" else (None, None, None)
        )
        row = (await db.execute(text("SELECT id FROM inventory_items WHERE upper(name)=upper(:n) LIMIT 1"),
                                {"n": med.description})).first()
        if row is None:
            item_id = _id("item", med.description.upper())
            low, high = QTY_RANGE.get(form, QTY_RANGE[None])
            await db.execute(text(
                "INSERT INTO inventory_items (id, name, generic_name, strength, ingredient_code, form, item_type, reorder_level, is_active)"
                " VALUES (:i,:n,:g,:s,:c,:f,:t,:r,true)"),
                {"i": item_id, "n": med.description, "g": generic_name, "s": strength,
                 "c": ingredient_code, "f": form, "t": item_type,
                 "r": Decimal(max(2, (low + high) // 10))})
            counts["items"] += 1
        else:
            item_id = row[0]
            if item_id == _id("item", med.description.upper()):
                # Ours from an earlier run: keep its reorder level in step with QTY_RANGE
                # and backfill any missing clinical metadata without overwriting admin edits.
                low, high = QTY_RANGE.get(form, QTY_RANGE[None])
                await db.execute(text(
                    "UPDATE inventory_items"
                    " SET reorder_level=:r,"
                    "     generic_name=COALESCE(generic_name, :g),"
                    "     strength=COALESCE(strength, :s),"
                    "     ingredient_code=COALESCE(ingredient_code, :c)"
                    " WHERE id=:i"),
                    {"r": Decimal(max(2, (low + high) // 10)), "g": generic_name,
                     "s": strength, "c": ingredient_code, "i": item_id})
        ctx.items[med.description.upper()] = (item_id, med.unit)
        low, high = QTY_RANGE.get(form, QTY_RANGE[None])
        # About one line in twelve is running short, as a real shelf does.
        qty = rng.randint(0, max(1, (low + high) // 12)) if rng.random() < 0.04 else rng.randint(low, high)
        batch_id = _id("batch", med.description.upper(), med.batch)
        current = (await db.execute(text(
            "SELECT id, quantity FROM inventory_batches WHERE item_id=:it AND batch_number=:b AND stock_location_id=:l"),
            {"it": item_id, "b": med.batch, "l": location})).first()
        if current is None:
            await db.execute(text(
                "INSERT INTO inventory_batches (id, item_id, batch_number, expiry_date, quantity, purchase_rate,"
                " issue_rate_mrp, stock_location_id) VALUES (:i,:it,:b,:e,0,:pr,:mrp,:l)"),
                {"i": batch_id, "it": item_id, "b": med.batch, "e": med.expiry,
                 "pr": (med.rate * Decimal("0.8")).quantize(Decimal("0.01")), "mrp": med.rate, "l": location})
            counts["batches"] += 1
            kind, delta, reason = "purchase", Decimal(qty), "Opening stock from the pharmacy medicine list"
        else:
            # stock_ledger is append-only, so a rerun corrects the batch with an
            # adjustment rather than deleting and re-buying it.
            batch_id, delta = current[0], Decimal(qty) - current[1]
            kind, reason = "adjustment", "Stock reset to the pharmacy medicine list"
            if delta:
                counts["adjusted"] = counts.get("adjusted", 0) + 1
        # The batch starts at 0: trg_stock_ledger_apply_to_batch adds the
        # ledger row's quantity to it, and is the only way quantity may change.
        if delta:
            await db.execute(text(
                "INSERT INTO stock_ledger (id, item_id, batch_id, transaction_type, quantity, reference_type,"
                " performed_by, reason) VALUES (:i,:it,:b,:k,:q,'opening_stock',:u,:r)"),
                {"i": uuid.uuid4(), "it": item_id, "b": batch_id, "k": kind, "q": delta, "u": pharmacist, "r": reason})
    return counts


def _pick_medicines(ctx: Context, keywords: list[str], rng: random.Random, n: int) -> list[tuple[uuid.UUID, str, str]]:
    names = list(ctx.items)
    chosen: list[str] = []
    for kw in rng.sample(keywords, len(keywords)):
        matches = [m for m in names if re.search(rf"\b{re.escape(kw)}", m) and m not in chosen]
        if matches:
            chosen.append(rng.choice(matches))
        if len(chosen) >= n:
            break
    return [(ctx.items[m][0], m, ctx.items[m][1]) for m in chosen]


def _route(unit: str) -> str:
    return {"INJ": "IV", "FLUID": "IV", "NEB": "Inhalation", "OINTMENT": "Topical", "EYE DROP": "Eye",
            "SYRUP": "Oral", "SACHET": "Oral", "TAB": "Oral", "CAP": "Oral"}.get(unit, "Oral")


async def _prescribe(db: AsyncSession, ctx: Context, *, encounter_id, patient_id, doctor, when, keywords,
                     rng: random.Random, days: int, inpatient: bool) -> int:
    meds = _pick_medicines(ctx, keywords, rng, rng.randint(2, 4))
    if not meds:
        return 0
    rx_id = uuid.uuid4()
    await db.execute(text(
        "INSERT INTO prescriptions (id, encounter_id, patient_id, facility_id, created_by, created_at, updated_at)"
        " VALUES (:i,:e,:p,:f,:u,:t,:t)"),
        {"i": rx_id, "e": encounter_id, "p": patient_id, "f": ctx.facility.id, "u": doctor, "t": when})
    for item_id, name, unit in meds:
        dosage, freq = rng.choice(FREQUENCIES)
        if unit in ("INJ", "FLUID") and not inpatient:
            freq = "Once"
        await db.execute(text(
            "INSERT INTO prescription_items (id, prescription_id, medicine_item_id, medicine_name, dosage,"
            " frequency, duration_days, route, instructions, status, created_at, updated_at)"
            " VALUES (:i,:rx,:m,:n,:d,:f,:days,:r,:ins,'prescribed',:t,:t)"),
            {"i": uuid.uuid4(), "rx": rx_id, "m": item_id, "n": name.title(), "d": dosage, "f": freq,
             "days": days, "r": _route(unit), "ins": "After food" if _route(unit) == "Oral" else None, "t": when})
    return len(meds)


# =============================================================================== patients


def _identities(rows: list[RegisterRow]) -> tuple[dict[int, str], int, int]:
    """UHID per register row. ECHS/ESI registers reuse one UHID across family
    members, so a UHID shared by clearly different people gets a /2, /3 suffix
    for the second and later person; spelling variants of one name stay one."""
    by_uhid: dict[str, list[tuple[str, str]]] = defaultdict(list)
    resolved: dict[int, str] = {}
    split = merged = 0
    for i, row in enumerate(rows):
        people = by_uhid[row.uhid]
        for n, (name, sex) in enumerate(people):
            if sex == row.sex and difflib.SequenceMatcher(None, name, row.name).ratio() >= 0.75:
                resolved[i] = row.uhid if n == 0 else f"{row.uhid}/{n + 1}"
                merged += name != row.name
                break
        else:
            people.append((row.name, row.sex))
            n = len(people) - 1
            resolved[i] = row.uhid if n == 0 else f"{row.uhid}/{n + 1}"
            split += n > 0
    return resolved, split, merged


def _scheme(row: RegisterRow) -> str:
    prefix = (row.ipd_no or "").upper()
    if prefix.startswith("SH/ECH"):
        return "ECHS"
    if prefix.startswith("SH/ESI"):
        return "ESIC"
    return "General"


def _ipd_diagnosis(row: RegisterRow, rng: random.Random):
    if row.age < 14:
        return rng.choice(PAED_DIAGNOSES)
    pool = [d for d in IPD_DIAGNOSES
            if not (d[2] == "OBG" and (row.sex != "female" or not 18 <= row.age <= 42))]
    return rng.choice(pool)


def _ward_for(dx, row: RegisterRow) -> str:
    hint = dx[3]
    if hint:
        return hint
    return "FEMALE" if row.sex == "female" else "MALE"


async def load_admissions(db: AsyncSession, ctx: Context, rows: list[RegisterRow], rng: random.Random) -> dict:
    fid = ctx.facility.id
    reception = ctx.users["rc.ankit.kumar"]
    nurse = ctx.users["sn.sunita.devi"]
    uhids, split, merged = _identities(rows)
    patients: dict[str, uuid.UUID] = {}
    used_visit_numbers: set[str] = set()
    free = {key: list(beds) for key, beds in ctx.beds.items()}
    stats = defaultdict(int)
    stats["uhid_shared_split"], stats["name_spelling_merged"] = split, merged

    # Oldest first, so readmissions land after the first stay.
    order = sorted(range(len(rows)), key=lambda i: (rows[i].admitted_on or rows[i].month or date.min, i))
    for i in order:
        row = rows[i]
        uhid = uhids[i]
        if uhid not in patients:
            pid = _id("patient", uhid)
            await db.execute(text(
                "INSERT INTO patients (id, uhid, full_name, sex, age_years, identity_path, identity_status,"
                " facility_id, created_by, created_at, updated_at) VALUES (:i,:u,:n,:s,:a,'demographics_only',"
                "'identity_unverified',:f,:c,:t,:t)"),
                {"i": pid, "u": uhid, "n": row.name, "s": row.sex, "a": max(row.age, 0), "f": fid, "c": reception,
                 "t": _at(row.admitted_on or row.month or date.today(), 9)})
            patients[uhid] = pid
            stats["patients"] += 1
        pid = patients[uhid]

        admitted_on = row.admitted_on
        if admitted_on is None:
            admitted_on = row.month or date.today()
            stats["missing_admission_date"] += 1
        discharged_on = None if row.admitted else row.discharged_on
        if not row.admitted and discharged_on is None:
            discharged_on = admitted_on + timedelta(days=rng.randint(2, 6))
            stats["missing_discharge_date"] += 1
        if discharged_on is not None and discharged_on < admitted_on:
            discharged_on = admitted_on
            stats["discharge_before_admission"] += 1

        dx = _ipd_diagnosis(row, rng)
        code, title, dept, _hint, complaint, keywords = dx
        ward = _ward_for(dx, row)
        doctors = ctx.doctors_by_dept.get(dept) or ctx.doctors_by_dept["GENMED"]
        doctor = rng.choice(doctors)
        admitted_at = _at(admitted_on, rng.randint(8, 21), rng.randint(0, 59))

        visit_number = row.ipd_no if row.ipd_no and row.ipd_no not in used_visit_numbers else f"IPD-{uhid}-{row.adm}"
        if visit_number in used_visit_numbers:
            visit_number = f"{visit_number}-{i}"
        used_visit_numbers.add(visit_number)
        visit_id = _id("visit", i, visit_number)
        await db.execute(text(
            "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
            " visit_date, created_by, created_at, updated_at) VALUES (:i,:n,:p,:f,:d,'ipd',:s,:t,:c,:t,:t)"),
            {"i": visit_id, "n": visit_number, "p": pid, "f": fid, "d": ctx.departments[dept],
             "s": "in_service" if row.admitted else "completed", "t": admitted_at, "c": reception})

        if row.admitted:
            # The ward the diagnosis belongs in; when it is full, the general
            # ward for the patient's sex, then any ward with a free bed. The
            # admission records the ward the bed is actually in.
            general = "FEMALE" if row.sex == "female" else "MALE"
            ward = next(w for w in (ward, general, *free) if free[w])
            bed = free[ward].pop(0)
            await db.execute(text("UPDATE beds SET status='occupied' WHERE id=:b"), {"b": bed})
        else:
            bed = rng.choice(ctx.beds[ward])
        scheme = _scheme(row)
        reason = title if scheme == "General" else f"{title} ({scheme}{' case ' + row.case_no if row.case_no else ''})"
        admission_id = _id("admission", visit_id)
        await db.execute(text(
            "INSERT INTO admissions (id, visit_id, patient_id, ward_id, bed_id, admitted_at, reason, status,"
            " created_by, created_at, updated_at) VALUES (:i,:v,:p,:w,:b,:t,:r,:s,:c,:t,:t)"),
            {"i": admission_id, "v": visit_id, "p": pid, "w": ctx.wards[ward], "b": bed, "t": admitted_at,
             "r": reason, "s": "admitted" if row.admitted else "discharged", "c": doctor})
        stats["admitted_now" if row.admitted else "discharged"] += 1
        stats[f"scheme_{scheme}"] += 1

        encounter_id = _id("encounter", visit_id)
        seen_at = admitted_at + timedelta(minutes=rng.randint(15, 60))
        await db.execute(text(
            "INSERT INTO encounters (id, visit_id, provider_user_id, facility_id, encounter_type, chief_complaint,"
            " started_at, ended_at, assessment, plan, note_status, created_by, created_at, updated_at)"
            " VALUES (:i,:v,:p,:f,'consultation',:cc,:s,:e,:a,:pl,'stored',:p,:s,:s)"),
            {"i": encounter_id, "v": visit_id, "p": doctor, "f": fid, "cc": complaint.capitalize(), "s": seen_at,
             "e": seen_at + timedelta(minutes=20), "a": title, "pl": "Admit, investigate and treat; review daily."})
        await db.execute(text(
            "INSERT INTO diagnoses (id, encounter_id, icd_code, icd_version, diagnosis_text, diagnosis_type,"
            " is_primary, facility_id, created_by, created_at, updated_at)"
            " VALUES (:i,:e,:c,'icd10',:t,:dt,true,:f,:u,:s,:s)"),
            {"i": uuid.uuid4(), "e": encounter_id, "c": code, "t": title,
             "dt": "provisional" if row.admitted else "final", "f": fid, "u": doctor, "s": seen_at})
        stats["diagnoses"] += 1
        stay = ((discharged_on or date.today()) - admitted_on).days
        stats["prescription_items"] += await _prescribe(
            db, ctx, encounter_id=encounter_id, patient_id=pid, doctor=doctor, when=seen_at, keywords=keywords,
            rng=rng, days=max(stay, 1), inpatient=True)
        stats["prescriptions"] += 1

        # Admission vitals, recorded by the ward nurse against the admission.
        await db.execute(text(
            "INSERT INTO vitals (id, admission_id, patient_id, measured_at, temp_c, pulse_bpm, resp_rate,"
            " bp_systolic, bp_diastolic, spo2_pct, created_by, created_at, updated_at)"
            " VALUES (:i,:a,:p,:t,:temp,:pulse,:rr,:sys,:dia,:spo2,:u,:t,:t)"),
            {"i": uuid.uuid4(), "a": admission_id, "p": pid, "t": admitted_at + timedelta(minutes=10),
             "temp": Decimal(str(round(rng.uniform(36.6, 39.2), 1))), "pulse": rng.randint(72, 118),
             "rr": rng.randint(14, 24), "sys": rng.randint(100, 168), "dia": rng.randint(62, 98),
             "spo2": rng.randint(91, 99), "u": nurse})

        if discharged_on is not None:
            await db.execute(text(
                "INSERT INTO discharges (id, admission_id, discharged_at, discharge_type, discharge_summary,"
                " follow_up_date, created_by, created_at, updated_at) VALUES (:i,:a,:t,'discharged',:s,:fu,:u,:t,:t)"),
                {"i": _id("discharge", admission_id), "a": admission_id,
                 "t": max(_at(discharged_on, rng.randint(11, 16), rng.randint(0, 59)), seen_at + timedelta(hours=2)),
                 "s": f"Admitted with {complaint}. Treated for {title.lower()}. Stable at discharge.",
                 "fu": discharged_on + timedelta(days=7), "u": doctor})
    return dict(stats)


async def load_opd(db: AsyncSession, ctx: Context, today: date, days: int, rng: random.Random) -> dict:
    """Review visits by registered patients over the last ``days`` days, and today's clinic."""
    fid = ctx.facility.id
    reception = ctx.users["rc.ankit.kumar"]
    labtech = ctx.users["lab.ravi.pal"]
    people = [(r[0], r[1], r[2]) for r in (await db.execute(text(
        "SELECT id, sex, age_years FROM patients WHERE facility_id=:f AND deleted_at IS NULL"), {"f": fid})).all()]
    stats = defaultdict(int)
    if not people:
        return {}
    for offset in range(days, -1, -1):
        day = today - timedelta(days=offset)
        weekday = day.weekday()
        if weekday == 6:
            per_day = rng.randint(6, 12)            # Sunday: emergencies and a short clinic
        else:
            per_day = rng.randint(28, 52) + (8 if weekday == 0 else 0)
        for n in range(per_day):
            pid, sex, age = rng.choice(people)
            pool = [d for d in OPD_DIAGNOSES if not (d[0] == "Z34.9" and (sex != "female" or not 18 <= (age or 0) <= 42))]
            code, title, dept, complaint, keywords = rng.choices(pool, [_opd_weight(d[0], day) for d in pool])[0]
            doctor = rng.choice(ctx.doctors_by_dept.get(dept) or ctx.doctors_by_dept["GENMED"])
            when = _at(day, rng.randint(9, 16), rng.randint(0, 59))
            is_today = offset == 0
            now_local = datetime.now(IST)
            if is_today and when.astimezone(IST) > now_local:
                when = (now_local - timedelta(minutes=rng.randint(5, 240))).astimezone(UTC)
            status = "completed"
            if is_today:
                status = rng.choices(["completed", "waiting", "in_consultation", "pharmacy_pending"], [6, 3, 1, 1])[0]
            visit_id = uuid.uuid4()
            await db.execute(text(
                "INSERT INTO visits (id, visit_number, patient_id, facility_id, department_id, visit_type, status,"
                " visit_date, created_by, created_at, updated_at) VALUES (:i,:n,:p,:f,:d,'opd',:s,:t,:c,:t,:t)"),
                {"i": visit_id, "n": f"OPD-SD-{day:%Y%m%d}-{n + 1:03d}", "p": pid, "f": fid,
                 "d": ctx.departments[dept], "s": status, "t": when, "c": reception})
            stats["opd_visits"] += 1
            if status == "waiting":
                continue
            encounter_id = uuid.uuid4()
            seen_at = when + timedelta(minutes=rng.randint(10, 50))
            await db.execute(text(
                "INSERT INTO encounters (id, visit_id, provider_user_id, facility_id, encounter_type, chief_complaint,"
                " started_at, ended_at, assessment, plan, note_status, created_by, created_at, updated_at)"
                " VALUES (:i,:v,:p,:f,:et,:cc,:s,:e,:a,:pl,'stored',:p,:s,:s)"),
                {"i": encounter_id, "v": visit_id, "p": doctor, "f": fid,
                 "et": "follow_up" if code in ("Z09", "I10", "E11.9", "E03.9", "I25.1") else "consultation",
                 "cc": complaint.capitalize(), "s": seen_at, "e": seen_at + timedelta(minutes=12), "a": title,
                 "pl": "Medicines as prescribed; review in two weeks."})
            await db.execute(text(
                "INSERT INTO diagnoses (id, encounter_id, icd_code, icd_version, diagnosis_text, diagnosis_type,"
                " is_primary, facility_id, created_by, created_at, updated_at)"
                " VALUES (:i,:e,:c,'icd10',:t,'final',true,:f,:u,:s,:s)"),
                {"i": uuid.uuid4(), "e": encounter_id, "c": code, "t": title, "f": fid, "u": doctor, "s": seen_at})
            stats["diagnoses"] += 1
            stats["prescription_items"] += await _prescribe(
                db, ctx, encounter_id=encounter_id, patient_id=pid, doctor=doctor, when=seen_at, keywords=keywords,
                rng=rng, days=rng.choice([5, 7, 14, 30]), inpatient=False)
            stats["prescriptions"] += 1
            if rng.random() < 0.3:
                order_id = uuid.uuid4()
                await db.execute(text(
                    "INSERT INTO orders (id, order_number, encounter_id, patient_id, order_type, priority, status,"
                    " ordered_at, facility_id, fulfilment_mode, created_by, created_at, updated_at)"
                    " VALUES (:i,:n,:e,:p,'lab','routine','placed',:t,:f,'internal',:u,:t,:t)"),
                    {"i": order_id, "n": f"ORD-SD-{day:%Y%m%d}-{n + 1:03d}", "e": encounter_id, "p": pid,
                     "t": seen_at, "f": fid, "u": doctor})
                code_, test, sample = rng.choice(LAB_TESTS)
                done = not is_today or rng.random() < 0.4
                item_id = uuid.uuid4()
                await db.execute(text(
                    "INSERT INTO lab_order_items (id, order_id, accession_number, test_code, test_name, sample_type,"
                    " status, created_by, created_at, updated_at) VALUES (:i,:o,:a,:c,:t,:s,:st,:u,:ts,:ts)"),
                    {"i": item_id, "o": order_id, "a": f"SD{day:%y%m%d}{n + 1:03d}", "c": code_, "t": test,
                     "s": sample, "st": "completed" if done else "placed", "u": doctor, "ts": seen_at})
                if done:
                    await db.execute(text(
                        "INSERT INTO lab_results (id, lab_order_item_id, version, is_current, result_data, status,"
                        " created_by, created_at, updated_at) VALUES (:i,:it,1,true,CAST(:d AS jsonb),'final',:u,:t,:t)"),
                        {"i": uuid.uuid4(), "it": item_id, "d": '{"value": "within reference range"}', "u": labtech,
                         "t": seen_at + timedelta(hours=2)})
                stats["lab_orders"] += 1
    return dict(stats)


async def ensure_icd_titles(db: AsyncSession) -> int:
    """Disease trends label codes from icd_codes; make sure the codes used here have their titles."""
    added = 0
    codes = {(d[0], d[1]) for d in IPD_DIAGNOSES + PAED_DIAGNOSES} | {(d[0], d[1]) for d in OPD_DIAGNOSES}
    for code, title in sorted(codes):
        exists = (await db.execute(text("SELECT 1 FROM icd_codes WHERE version='icd10' AND code=:c"), {"c": code})).first()
        if exists is None:
            await db.execute(text("INSERT INTO icd_codes (id, version, code, title) VALUES (:i,'icd10',:c,:t)"),
                             {"i": _id("icd10", code), "c": code, "t": title})
            added += 1
    return added


async def reset(db: AsyncSession, facility_id: uuid.UUID) -> None:
    """Remove the facility's clinical rows; keep the facility, its staff and structure.

    Stock stays: stock_ledger is append-only, and load_pharmacy brings each
    batch back to the list's quantity with an adjustment instead."""
    pats = "SELECT id FROM patients WHERE facility_id = :f"
    statements = [
        "DELETE FROM lab_results WHERE lab_order_item_id IN (SELECT id FROM lab_order_items WHERE order_id IN (SELECT id FROM orders WHERE facility_id = :f))",
        "DELETE FROM lab_order_items WHERE order_id IN (SELECT id FROM orders WHERE facility_id = :f)",
        "DELETE FROM orders WHERE facility_id = :f",
        "DELETE FROM prescription_items WHERE prescription_id IN (SELECT id FROM prescriptions WHERE facility_id = :f)",
        "DELETE FROM prescriptions WHERE facility_id = :f",
        "DELETE FROM diagnoses WHERE facility_id = :f",
        f"DELETE FROM vitals WHERE patient_id IN ({pats})",
        "DELETE FROM discharges WHERE admission_id IN (SELECT a.id FROM admissions a JOIN wards w ON w.id = a.ward_id WHERE w.facility_id = :f)",
        "DELETE FROM admissions WHERE ward_id IN (SELECT id FROM wards WHERE facility_id = :f)",
        "DELETE FROM encounters WHERE facility_id = :f",
        "DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE facility_id = :f)",
        "DELETE FROM invoices WHERE facility_id = :f",
        "DELETE FROM visits WHERE facility_id = :f",
        "DELETE FROM patients WHERE facility_id = :f",
        "UPDATE beds SET status = 'vacant' WHERE ward_id IN (SELECT id FROM wards WHERE facility_id = :f)",
        "DELETE FROM diagnosis_daily_counts WHERE facility_id = :f",
        "DELETE FROM facility_pulse WHERE facility_id = :f",
    ]
    for stmt in statements:
        async with db.begin_nested():
            try:
                await db.execute(text(stmt), {"f": facility_id})
            except Exception as exc:  # a table this deployment does not have is not a reason to stop
                if "does not exist" not in str(exc):
                    raise


async def backfill_diagnosis_counts(db: AsyncSession, facility: Facility, start: date, end: date) -> int:
    tz = ZoneInfo(facility.timezone)
    day, n = start, 0
    while day <= end:
        await monitor._count_diagnoses(db, facility.id, day, tz)  # noqa: SLF001 -- same rollup the capture writes
        day += timedelta(days=1)
        n += 1
    return n


# =============================================================================== main


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--patients", action="append", default=[], help="IPD register .xlsx (repeatable)")
    ap.add_argument("--medicines", help="pharmacy medicine list .xlsx")
    ap.add_argument("--state", default="UP")
    ap.add_argument("--district", default="Mathura")
    ap.add_argument("--opd-days", type=int, default=90)
    ap.add_argument("--credentials-out", help="CSV for new logins' temporary passwords (keep it private)")
    ap.add_argument("--reset", action="store_true", help="remove this facility's clinical rows and stock first")
    ap.add_argument("--no-keycloak", action="store_true",
                    help="local testing only: staff must already exist; no Keycloak calls are made")
    args = ap.parse_args()

    rng = random.Random(SEED)
    today = datetime.now(IST).date()
    credentials: list[dict] = []
    async with SessionLocal() as db:
        facility = await ensure_facility(db, args.state, args.district)
        ctx = Context(facility=facility)
        if args.reset:
            await reset(db, facility.id)
        await ensure_structure(db, ctx)
        await ensure_staff(db, ctx, credentials, keycloak=not args.no_keycloak)
        await ensure_monitor(db, credentials, args.state, args.district, keycloak=not args.no_keycloak)
        # Commit identities before the bulk load: a Keycloak account is not
        # rolled back with the transaction, so its users row must not be either.
        await db.commit()

        summary: dict[str, object] = {"rosters": await ensure_rosters(db, ctx, today, args.opd_days)}
        summary["icd_titles_added"] = await ensure_icd_titles(db)
        await ensure_catalogue_seeded(db)
        existing = (await db.execute(text("SELECT count(*) FROM patients WHERE facility_id=:f"),
                                     {"f": facility.id})).scalar_one()
        if args.medicines:
            summary["pharmacy"] = await load_pharmacy(db, ctx, read_medicines(args.medicines), rng)
        if args.patients:
            if existing:
                print(f"✗ {FACILITY_NAME} already has {existing} patients. Rerun with --reset to reload.")
                await db.rollback()
                return 1
            rows = read_registers(args.patients)
            summary["register_rows"] = len(rows)
            summary["ipd"] = await load_admissions(db, ctx, rows, rng)
            summary["opd"] = await load_opd(db, ctx, today, args.opd_days, rng)
        first = (await db.execute(text("SELECT min(created_at)::date FROM diagnoses WHERE facility_id=:f"),
                                  {"f": facility.id})).scalar_one()
        if first:
            summary["diagnosis_days"] = await backfill_diagnosis_counts(db, facility, first, today)
        await monitor.capture_facility(db, facility, now=datetime.now(UTC))
        await db.commit()

    if credentials and args.credentials_out:
        with open(args.credentials_out, "w", newline="", encoding="utf-8") as fh:
            writer = csv.DictWriter(fh, fieldnames=["username", "name", "roles", "temporary_password"])
            writer.writeheader()
            writer.writerows(credentials)
    print(f"{FACILITY_NAME} ({FACILITY_CODE}) facility_id={facility.id}")
    for key, value in summary.items():
        print(f"  {key}: {value}")
    if credentials:
        where = args.credentials_out or "(not saved: pass --credentials-out)"
        print(f"  new logins: {len(credentials)}, temporary passwords written to {where}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
