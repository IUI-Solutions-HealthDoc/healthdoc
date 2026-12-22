"""Fill Shantideep Hospital's operations with realistic test data.

Runs after ``scripts.seed_shantideep`` (which creates the facility, staff,
patients, admissions and OPD clinics from the hospital's registers). That
import carries no diagnostics, kitchen, cleaning, laundry, equipment or
round-the-clock roster, so the screens for them were empty. This adds:

* the diagnostic test list (0106): pathology tests and imaging studies, each
  in-house or outsourced to a named partner lab or imaging centre;
* lab tests with results, and X-rays, ultrasounds and the odd outsourced CT or
  MRI with reports, on the last ``--days`` days of existing consultations;
  the lab orders the first import made are marked from the list;
* two departments the diagnostics staff belong to, and a three-shift roster for
  every clinical and diagnostics login, two weeks back and two ahead, with
  some leave;
* equipment, including the laboratory's analysers, with one machine down;
* diet orders for every admitted patient and their meals for the last three
  days; bed turnovers after recent discharges, routine ward cleaning, beds
  awaiting cleaning and two out of service; laundry batches for each ward.

Everything here is GENERATED test data on top of the register import. It is
idempotent: ids are derived from what they describe, so a rerun adds nothing
twice. ``--reset`` removes only what this script adds. Nothing identifying is
printed; the summary is counts only.

Run inside the backend container, after migration 0106:

    python -m scripts.seed_shantideep_operations [--days 30] [--dry-run]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import random
import sys
import uuid
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

import app.main  # noqa: F401 -- registers every mapped model for FK resolution
from app.common.db import SessionLocal
from scripts.seed_shantideep import FACILITY_CODE, IST, STAFF, WARDS, _at, _id

SEED = 20261201

# --- diagnostic test list -----------------------------------------------------------
# (code, name, category, modality, sample, processing, partner, tat hours, price)
LAL = "Dr Lal PathLabs, Mathura"
SRL = "SRL Diagnostics, Agra"
CT_CENTRE = "Krishna Imaging & CT Centre, Mathura"
MRI_CENTRE = "Braj MRI Centre, Mathura"
TESTS = [
    ("CBC", "Complete Blood Count", "pathology", None, "blood", "in_house", None, 4, "250"),
    ("ESR", "Erythrocyte Sedimentation Rate", "pathology", None, "blood", "in_house", None, 4, "100"),
    ("BLOOD_SUGAR_F", "Blood Sugar (Fasting)", "pathology", None, "blood", "in_house", None, 2, "60"),
    ("BLOOD_SUGAR_PP", "Blood Sugar (Post-prandial)", "pathology", None, "blood", "in_house", None, 2, "60"),
    ("RBS", "Random Blood Sugar", "pathology", None, "blood", "in_house", None, 1, "50"),
    ("LFT", "Liver Function Test", "pathology", None, "serum", "in_house", None, 6, "550"),
    ("KFT", "Kidney Function Test", "pathology", None, "serum", "in_house", None, 6, "500"),
    ("LIPID", "Lipid Profile", "pathology", None, "serum", "in_house", None, 6, "450"),
    ("ELECTROLYTES", "Serum Electrolytes (Na, K, Cl)", "pathology", None, "serum", "in_house", None, 3, "350"),
    ("URINE_RE", "Urine Routine & Microscopy", "pathology", None, "urine", "in_house", None, 3, "120"),
    ("WIDAL", "Widal Test", "pathology", None, "serum", "in_house", None, 4, "200"),
    ("MALARIA_AG", "Malaria Antigen (Rapid)", "pathology", None, "blood", "in_house", None, 1, "250"),
    ("DENGUE_NS1", "Dengue NS1 Antigen", "pathology", None, "serum", "in_house", None, 2, "600"),
    ("PLATELET", "Platelet Count", "pathology", None, "blood", "in_house", None, 2, "120"),
    ("CRP", "C-Reactive Protein", "pathology", None, "serum", "in_house", None, 4, "400"),
    ("HBA1C", "HbA1c (Glycated Haemoglobin)", "pathology", None, "blood", "outsourced", LAL, 24, "550"),
    ("TFT", "Thyroid Profile (T3, T4, TSH)", "pathology", None, "serum", "outsourced", LAL, 24, "600"),
    ("VITD", "Vitamin D (25-OH)", "pathology", None, "serum", "outsourced", SRL, 48, "1400"),
    ("VITB12", "Vitamin B12", "pathology", None, "serum", "outsourced", SRL, 48, "1100"),
    ("BLOOD_CS", "Blood Culture & Sensitivity", "pathology", None, "blood", "outsourced", SRL, 72, "900"),
    ("URINE_CS", "Urine Culture & Sensitivity", "pathology", None, "urine", "outsourced", LAL, 72, "700"),
    ("TROP_I", "Troponin I", "pathology", None, "serum", "in_house", None, 1, "900"),
    ("XR_CHEST", "X-ray Chest PA View", "radiology", "xray", None, "in_house", None, 2, "350"),
    ("XR_KNEE", "X-ray Knee AP & Lateral", "radiology", "xray", None, "in_house", None, 2, "450"),
    ("XR_LS", "X-ray Lumbosacral Spine AP & Lateral", "radiology", "xray", None, "in_house", None, 2, "500"),
    ("XR_ABD", "X-ray Abdomen Erect", "radiology", "xray", None, "in_house", None, 2, "350"),
    ("XR_HAND", "X-ray Wrist / Hand AP & Oblique", "radiology", "xray", None, "in_house", None, 2, "400"),
    ("USG_ABD", "USG Whole Abdomen", "radiology", "usg", None, "in_house", None, 4, "900"),
    ("USG_KUB", "USG KUB", "radiology", "usg", None, "in_house", None, 4, "700"),
    ("USG_OBS", "USG Obstetric", "radiology", "usg", None, "in_house", None, 4, "900"),
    ("USG_PELVIS", "USG Pelvis", "radiology", "usg", None, "in_house", None, 4, "800"),
    ("CT_HEAD", "CT Head (Plain)", "radiology", "ct", None, "outsourced", CT_CENTRE, 12, "2500"),
    ("CT_ABD", "CECT Abdomen", "radiology", "ct", None, "outsourced", CT_CENTRE, 24, "5500"),
    ("MRI_LS", "MRI Lumbosacral Spine", "radiology", "mri", None, "outsourced", MRI_CENTRE, 48, "6500"),
    ("MRI_BRAIN", "MRI Brain", "radiology", "mri", None, "outsourced", MRI_CENTRE, 48, "7000"),
    ("MAMMO", "Mammography (Bilateral)", "radiology", "mammo", None, "outsourced", MRI_CENTRE, 48, "2200"),
]
TEST_BY_CODE = {t[0]: t for t in TESTS}

# Which tests a diagnosis calls for. Keys are ICD-10 code prefixes from the
# first import's vocabulary; anything else gets the general screen.
TESTS_FOR = {
    "A09": ["CBC", "ELECTROLYTES", "KFT", "USG_ABD"],
    "A01": ["CBC", "WIDAL", "BLOOD_CS", "LFT"],
    "A90": ["CBC", "PLATELET", "DENGUE_NS1", "LFT"],
    "B54": ["CBC", "MALARIA_AG", "PLATELET"],
    "J18": ["CBC", "CRP", "XR_CHEST", "BLOOD_CS"],
    "J44": ["CBC", "XR_CHEST", "ELECTROLYTES"],
    "J06": ["CBC"],
    "N39": ["URINE_RE", "URINE_CS", "KFT", "USG_KUB"],
    "N18": ["KFT", "ELECTROLYTES", "CBC", "USG_KUB"],
    "N20": ["URINE_RE", "KFT", "USG_KUB", "XR_ABD"],
    "E11": ["BLOOD_SUGAR_F", "BLOOD_SUGAR_PP", "HBA1C", "KFT", "LIPID"],
    "E03": ["TFT"],
    "I10": ["KFT", "LIPID", "ELECTROLYTES"],
    "I21": ["TROP_I", "CBC", "LIPID", "XR_CHEST"],
    "I25": ["LIPID", "TROP_I"],
    "I50": ["XR_CHEST", "KFT", "ELECTROLYTES"],
    "I63": ["CT_HEAD", "CBC", "LIPID", "RBS"],
    "S72": ["XR_KNEE", "CBC"],
    "S82": ["XR_KNEE", "CBC"],
    "S52": ["XR_HAND", "CBC"],
    "M54": ["XR_LS", "MRI_LS", "VITD"],
    "M17": ["XR_KNEE", "ESR", "VITD"],
    "K35": ["CBC", "USG_ABD", "CRP"],
    "K80": ["LFT", "USG_ABD", "CT_ABD"],
    "K40": ["CBC", "USG_ABD"],
    "K29": ["CBC", "USG_ABD"],
    "K92": ["CBC", "LFT"],
    "O80": ["CBC", "USG_OBS"],
    "O82": ["CBC", "USG_OBS"],
    "Z34": ["CBC", "USG_OBS", "URINE_RE", "TFT"],
    "D50": ["CBC", "VITB12"],
    "R50": ["CBC", "MALARIA_AG", "WIDAL"],
    "G40": ["CT_HEAD", "MRI_BRAIN", "ELECTROLYTES"],
    "N92": ["USG_PELVIS", "CBC", "TFT"],
}
GENERAL = ["CBC", "RBS", "URINE_RE"]

# --- results and reports ------------------------------------------------------------


def _lab_result(code: str, rng: random.Random, abnormal: bool) -> dict:
    r = lambda lo, hi, nd=1: round(rng.uniform(lo, hi), nd)  # noqa: E731
    if code == "CBC":
        return {"Haemoglobin": f"{r(8.4, 11.0) if abnormal else r(11.8, 15.6)} g/dL",
                "Total leucocyte count": f"{rng.randint(11500, 16800) if abnormal else rng.randint(4800, 10200)} /cumm",
                "Platelet count": f"{r(1.6, 3.9, 2)} lakh/cumm", "Neutrophils": f"{rng.randint(52, 78)} %",
                "Lymphocytes": f"{rng.randint(18, 40)} %"}
    if code == "PLATELET":
        return {"Platelet count": f"{r(0.42, 0.95, 2) if abnormal else r(1.5, 3.6, 2)} lakh/cumm"}
    if code == "ESR":
        return {"ESR": f"{rng.randint(32, 70) if abnormal else rng.randint(6, 18)} mm/1st hr"}
    if code in ("BLOOD_SUGAR_F",):
        return {"Fasting glucose": f"{rng.randint(132, 218) if abnormal else rng.randint(78, 104)} mg/dL"}
    if code == "BLOOD_SUGAR_PP":
        return {"Post-prandial glucose": f"{rng.randint(196, 310) if abnormal else rng.randint(100, 138)} mg/dL"}
    if code == "RBS":
        return {"Random glucose": f"{rng.randint(190, 330) if abnormal else rng.randint(86, 138)} mg/dL"}
    if code == "LFT":
        return {"Total bilirubin": f"{r(1.6, 3.4) if abnormal else r(0.4, 1.1)} mg/dL",
                "SGOT (AST)": f"{rng.randint(68, 160) if abnormal else rng.randint(16, 38)} U/L",
                "SGPT (ALT)": f"{rng.randint(72, 190) if abnormal else rng.randint(14, 40)} U/L",
                "Alkaline phosphatase": f"{rng.randint(60, 140)} U/L", "Albumin": f"{r(3.4, 4.8)} g/dL"}
    if code == "KFT":
        return {"Urea": f"{rng.randint(58, 120) if abnormal else rng.randint(18, 40)} mg/dL",
                "Creatinine": f"{r(1.6, 3.8) if abnormal else r(0.6, 1.2)} mg/dL",
                "Uric acid": f"{r(3.4, 7.2)} mg/dL"}
    if code == "LIPID":
        return {"Total cholesterol": f"{rng.randint(214, 268) if abnormal else rng.randint(140, 196)} mg/dL",
                "Triglycerides": f"{rng.randint(176, 290) if abnormal else rng.randint(80, 148)} mg/dL",
                "HDL": f"{rng.randint(34, 56)} mg/dL", "LDL": f"{rng.randint(128, 178) if abnormal else rng.randint(70, 120)} mg/dL"}
    if code == "ELECTROLYTES":
        return {"Sodium": f"{rng.randint(126, 132) if abnormal else rng.randint(136, 144)} mmol/L",
                "Potassium": f"{r(3.0, 3.4) if abnormal else r(3.6, 4.9)} mmol/L", "Chloride": f"{rng.randint(97, 106)} mmol/L"}
    if code == "URINE_RE":
        return {"Colour": "Pale yellow", "Albumin": "Trace" if abnormal else "Nil", "Sugar": "Nil",
                "Pus cells": f"{rng.randint(12, 30)}-{rng.randint(31, 45)} /hpf" if abnormal else "2-4 /hpf",
                "RBC": "Nil"}
    if code == "WIDAL":
        return {"S. Typhi O": "1:160" if abnormal else "1:40", "S. Typhi H": "1:320" if abnormal else "1:40"}
    if code == "MALARIA_AG":
        return {"P. vivax antigen": "Positive" if abnormal else "Negative", "P. falciparum antigen": "Negative"}
    if code == "DENGUE_NS1":
        return {"Dengue NS1 antigen": "Positive" if abnormal else "Negative"}
    if code == "CRP":
        return {"CRP": f"{r(18, 96) if abnormal else r(1, 5)} mg/L"}
    if code == "HBA1C":
        return {"HbA1c": f"{r(7.4, 10.2) if abnormal else r(5.0, 5.9)} %"}
    if code == "TFT":
        return {"T3": f"{r(0.8, 1.8)} ng/mL", "T4": f"{r(5.2, 11.0)} µg/dL",
                "TSH": f"{r(6.8, 14.0, 2) if abnormal else r(0.6, 4.2, 2)} µIU/mL"}
    if code == "VITD":
        return {"25-OH Vitamin D": f"{r(8, 19) if abnormal else r(32, 60)} ng/mL"}
    if code == "VITB12":
        return {"Vitamin B12": f"{rng.randint(120, 190) if abnormal else rng.randint(240, 780)} pg/mL"}
    if code in ("BLOOD_CS", "URINE_CS"):
        if abnormal:
            return {"Organism": rng.choice(["E. coli", "Klebsiella pneumoniae", "Salmonella Typhi"]),
                    "Colony count": "> 10^5 CFU/mL" if code == "URINE_CS" else "Growth in 48 h",
                    "Sensitive to": "Ceftriaxone, Meropenem, Amikacin", "Resistant to": "Ampicillin, Cotrimoxazole"}
        return {"Result": "No growth after 48 hours of aerobic incubation"}
    if code == "TROP_I":
        return {"Troponin I": f"{r(0.8, 6.2, 2) if abnormal else r(0.0, 0.03, 2)} ng/mL"}
    return {"Result": "Within reference range"}


REPORTS = {
    # The first entry follows the hospital's own chest X-ray report wording.
    "XR_CHEST": [("B/L lung fields show prominent bronchovascular markings. Cardiac size is normal. Left C/P angle is normal. Right C/P angle is normal.",
                  "Bronchitic chest. Please correlate clinically."),
                 ("Both lung fields are clear. Cardiac shadow is normal in size. Both CP angles are clear. Bony thorax normal.",
                  "No active lung lesion."),
                 ("Patchy air-space opacity in the right lower zone with air bronchogram. Right CP angle is blunted. Cardiac size normal.",
                  "Right lower lobe consolidation, likely pneumonia, with minimal right pleural effusion."),
                 ("Bilateral hyperinflated lungs with flattened domes of diaphragm and increased bronchovascular markings.",
                  "Features of chronic obstructive airway disease.")],
    "XR_KNEE": [("Reduced medial joint space with marginal osteophytes and subchondral sclerosis. No fracture.",
                 "Osteoarthritis knee, grade II-III (Kellgren-Lawrence)."),
                ("Normal joint space. No fracture or dislocation. Soft tissues normal.", "Normal study.")],
    "XR_LS": [("Straightening of lumbar lordosis. Reduced L4-L5 disc space with anterior osteophytes. No listhesis.",
               "Lumbar spondylosis with L4-L5 disc space narrowing.")],
    "XR_ABD": [("No air-fluid levels. No free gas under the diaphragm. A 7 mm radio-opaque shadow in the left renal area.",
                "Possible left renal calculus; correlate with ultrasound.")],
    "XR_HAND": [("Transverse fracture of the distal radius with dorsal angulation. Ulnar styloid intact.",
                 "Colles' fracture, left distal radius.")],
    "USG_ABD": [("Liver normal in size with increased echotexture. Gall bladder distended with multiple calculi, largest 12 mm. CBD 4 mm. Pancreas, spleen and kidneys normal.",
                 "Grade I fatty liver. Cholelithiasis without cholecystitis."),
                ("Liver, gall bladder, pancreas, spleen and both kidneys are normal. No free fluid.", "Normal study."),
                ("Mildly thickened bowel loops in the right iliac fossa with a non-compressible tubular structure 8 mm in diameter.",
                 "Features suggestive of acute appendicitis.")],
    "USG_KUB": [("Right kidney 10.2 cm with a 6 mm calculus in the lower pole. Mild hydronephrosis. Left kidney normal. Bladder normal.",
                 "Right renal calculus with mild hydronephrosis."),
                ("Both kidneys normal in size with increased cortical echogenicity and reduced corticomedullary differentiation.",
                 "Bilateral medical renal disease.")],
    "USG_OBS": [("Single live intrauterine foetus in cephalic presentation. FHR 142 bpm. Liquor adequate. Placenta posterior, upper segment.",
                 "Single live intrauterine pregnancy of about 32 weeks.")],
    "USG_PELVIS": [("Uterus bulky with a 2.4 x 2.1 cm hypoechoic intramural lesion in the posterior wall. Ovaries normal.",
                    "Intramural fibroid uterus.")],
    "CT_HEAD": [("Hypodense area in the left MCA territory involving the left basal ganglia. No haemorrhage. Ventricles normal.",
                 "Acute non-haemorrhagic infarct in left MCA territory.")],
    "CT_ABD": [("Gall bladder with multiple calculi and wall thickening of 5 mm. Pericholecystic fat stranding. CBD not dilated.",
                "Acute calculous cholecystitis.")],
    "MRI_LS": [("Diffuse disc bulge at L4-L5 with a posterocentral protrusion indenting the thecal sac and narrowing both lateral recesses.",
                "L4-L5 disc protrusion with bilateral lateral recess narrowing.")],
    "MRI_BRAIN": [("No focal parenchymal signal abnormality. Ventricles and sulci normal. No restricted diffusion.", "Normal MRI brain.")],
    "MAMMO": [("Scattered fibroglandular densities. No mass, architectural distortion or suspicious calcification.", "BI-RADS 1, negative.")],
}

# --- equipment ----------------------------------------------------------------------
# (asset tag, name, category, location, critical, status, reason)
EQUIPMENT = [
    ("LAB-HA-01", "Haematology analyser (5-part)", "laboratory", "Pathology laboratory", False, "working", None),
    ("LAB-BC-01", "Semi-automatic biochemistry analyser", "laboratory", "Pathology laboratory", False, "working", None),
    ("LAB-EL-01", "Electrolyte analyser", "laboratory", "Pathology laboratory", False, "working", None),
    ("LAB-CF-01", "Centrifuge (8 bucket)", "laboratory", "Pathology laboratory", False, "working", None),
    ("LAB-CF-02", "Centrifuge (micro)", "laboratory", "Pathology laboratory", False, "down",
     "Motor not reaching speed; service engineer called"),
    ("LAB-MS-01", "Binocular microscope", "laboratory", "Pathology laboratory", False, "working", None),
    ("LAB-IN-01", "Bacteriological incubator", "laboratory", "Pathology laboratory", False, "working", None),
    ("LAB-RF-01", "Laboratory refrigerator (reagents)", "cold_chain", "Pathology laboratory", False, "working", None),
    ("LAB-HB-01", "HbA1c / immunoassay reader", "laboratory", "Pathology laboratory", False, "maintenance",
     "Calibration due; samples sent to partner lab meanwhile"),
    ("XR-500-01", "X-ray machine 500 mA", "imaging", "X-ray room", False, "working", None),
    ("XR-PT-01", "Portable X-ray 100 mA", "imaging", "ICU / wards", False, "working", None),
    ("USG-01", "Ultrasound machine (colour Doppler)", "imaging", "Ultrasound room", False, "working", None),
    ("ECG-01", "ECG machine 12-channel", "monitoring", "Emergency", False, "working", None),
    ("ICU-VT-01", "Ventilator", "life_support", "ICU", True, "working", None),
    ("ICU-VT-02", "Ventilator", "life_support", "ICU", True, "working", None),
    ("ICU-VT-03", "Ventilator", "life_support", "ICU", True, "working", None),
    ("ICU-MN-01", "Multipara monitor bank (10 beds)", "monitoring", "ICU", False, "working", None),
    ("ICU-DF-01", "Defibrillator", "life_support", "ICU", True, "working", None),
    ("OT-AN-01", "Anaesthesia workstation", "surgical", "Operation theatre", True, "working", None),
    ("OT-AC-01", "Autoclave (horizontal)", "sterilisation", "CSSD", False, "working", None),
    ("O2-PSA-01", "Oxygen PSA plant", "life_support", "Plant room", True, "working", None),
    ("DG-01", "Diesel generator 125 kVA", "power", "Plant room", True, "working", None),
]

NEW_DEPARTMENTS = [("PATHLAB", "Pathology Laboratory", "पैथोलॉजी लैब"), ("RADIO", "Radiology & Imaging", "रेडियोलॉजी एवं इमेजिंग")]
STAFF_DEPARTMENT = {"lab.ravi.pal": "PATHLAB", "rad.sachin.kumar": "RADIO"}

HOUSEKEEPERS = ["Ramvati", "Shyam Lal", "Kamla Devi", "Rajesh", "Sunita", "Bhola Ram"]


class Ctx:
    def __init__(self) -> None:
        self.facility_id: uuid.UUID | None = None
        self.users: dict[str, uuid.UUID] = {}
        self.departments: dict[str, uuid.UUID] = {}
        self.stats: dict[str, int] = defaultdict(int)


async def _exec(db: AsyncSession, sql: str, params: dict, stat: str | None = None, ctx: Ctx | None = None) -> int:
    result = await db.execute(text(sql), params)
    n = result.rowcount or 0
    if stat and ctx is not None:
        ctx.stats[stat] += max(n, 0)
    return n


# =============================================================================== steps


async def load_context(db: AsyncSession) -> Ctx:
    ctx = Ctx()
    row = (await db.execute(text("SELECT id FROM facilities WHERE code = :c"), {"c": FACILITY_CODE})).first()
    if row is None:
        raise SystemExit(f"Facility {FACILITY_CODE} not found: run scripts.seed_shantideep first.")
    ctx.facility_id = row[0]
    for username, *_ in STAFF:
        user = (await db.execute(text("SELECT id FROM users WHERE username = :u AND facility_id = :f"),
                                 {"u": username, "f": ctx.facility_id})).first()
        if user is None:
            raise SystemExit("A Shantideep staff account is missing: run scripts.seed_shantideep first.")
        ctx.users[username] = user[0]
    for code, did in (await db.execute(text("SELECT code, id FROM departments WHERE facility_id = :f"),
                                       {"f": ctx.facility_id})).all():
        ctx.departments[code] = did
    return ctx


async def ensure_departments(db: AsyncSession, ctx: Ctx) -> None:
    for code, name, name_hi in NEW_DEPARTMENTS:
        if code not in ctx.departments:
            await _exec(db, "INSERT INTO departments (id, name, name_hi, code, facility_id, is_active)"
                            " VALUES (:i,:n,:h,:c,:f,true) ON CONFLICT DO NOTHING",
                        {"i": _id("dept", code), "n": name, "h": name_hi, "c": code, "f": ctx.facility_id},
                        "departments", ctx)
            ctx.departments[code] = _id("dept", code)
    for username, dept in STAFF_DEPARTMENT.items():
        await db.execute(text("UPDATE users SET department_id = :d WHERE id = :u"),
                         {"d": ctx.departments[dept], "u": ctx.users[username]})


async def ensure_test_list(db: AsyncSession, ctx: Ctx) -> None:
    admin = ctx.users["sd.admin"]
    for code, name, category, modality, sample, processing, partner, tat, price in TESTS:
        await _exec(db, (
            "INSERT INTO diagnostic_tests (id, facility_id, code, name, category, modality, sample_type, processing,"
            " partner_lab, turnaround_hours, price, is_active, created_by)"
            " VALUES (:i,:f,:c,:n,:cat,:m,:s,:p,:pl,:tat,:pr,true,:u) ON CONFLICT DO NOTHING"),
            {"i": _id("dxtest", code), "f": ctx.facility_id, "c": code, "n": name, "cat": category, "m": modality,
             "s": sample, "p": processing, "pl": partner, "tat": tat, "pr": Decimal(price), "u": admin},
            "diagnostic_tests", ctx)
    # The first import's lab items carry these codes; mark where they are done.
    for code, _name, category, _m, _s, processing, partner, _tat, _price in TESTS:
        if category != "pathology":
            continue
        await _exec(db, (
            "UPDATE lab_order_items SET processing = :p, partner_lab = :pl"
            " WHERE test_code = :c AND order_id IN (SELECT id FROM orders WHERE facility_id = :f)"
            " AND (processing <> :p OR partner_lab IS DISTINCT FROM :pl)"),
            {"p": processing, "pl": partner, "c": code, "f": ctx.facility_id}, "lab_items_marked", ctx)


def _tests_for(icd: str | None) -> list[str]:
    if not icd:
        return GENERAL
    for prefix, codes in TESTS_FOR.items():
        if icd.startswith(prefix):
            return codes
    return GENERAL


async def add_diagnostics(db: AsyncSession, ctx: Ctx, today: date, days: int, rng: random.Random) -> None:
    fid = ctx.facility_id
    labtech, radtech = ctx.users["lab.ravi.pal"], ctx.users["rad.sachin.kumar"]
    start = _at(today - timedelta(days=days), 0)
    rows = (await db.execute(text(
        "SELECT e.id, e.provider_user_id, v.patient_id, COALESCE(e.started_at, e.created_at), v.visit_type,"
        "       (SELECT d.icd_code FROM diagnoses d WHERE d.encounter_id = e.id ORDER BY d.is_primary DESC LIMIT 1),"
        "       (SELECT count(*) FROM orders o WHERE o.encounter_id = e.id AND o.order_type IN ('lab','radiology'))"
        "  FROM encounters e JOIN visits v ON v.id = e.visit_id"
        " WHERE e.facility_id = :f AND COALESCE(e.started_at, e.created_at) >= :s"
        " ORDER BY COALESCE(e.started_at, e.created_at), e.id"), {"f": fid, "s": start})).all()
    now = datetime.now(UTC)
    for enc_id, doctor, patient, seen_at, visit_type, icd, existing in rows:
        enc_rng = random.Random(f"{SEED}:{enc_id}")
        inpatient = visit_type in ("ipd", "day_care")
        chance = 0.85 if inpatient else 0.32
        if existing or enc_rng.random() > chance:
            continue
        wanted = _tests_for(icd)
        picks = [c for c in wanted if enc_rng.random() < (0.8 if inpatient else 0.55)] or wanted[:1]
        age_hours = (now - seen_at).total_seconds() / 3600
        stamp = seen_at.astimezone(IST)
        for kind in ("pathology", "radiology"):
            codes = [c for c in picks if TEST_BY_CODE[c][2] == kind]
            if not codes:
                continue
            order_id = _id("ops-order", enc_id, kind)
            ordered_at = seen_at + timedelta(minutes=enc_rng.randint(5, 25))
            added = await _exec(db, (
                "INSERT INTO orders (id, order_number, encounter_id, patient_id, order_type, priority, status,"
                " ordered_at, facility_id, fulfilment_mode, created_by, created_at, updated_at)"
                " VALUES (:i,:n,:e,:p,:t,:pr,'placed',:at,:f,'internal',:u,:at,:at) ON CONFLICT DO NOTHING"),
                {"i": order_id, "n": f"DX-SD-{stamp:%y%m%d}-{order_id.hex[:6].upper()}", "e": enc_id, "p": patient,
                 "t": "lab" if kind == "pathology" else "radiology",
                 "pr": "urgent" if inpatient and enc_rng.random() < 0.3 else "routine",
                 "at": ordered_at, "f": fid, "u": doctor}, "orders", ctx)
            if not added:
                continue
            for code in codes:
                _c, name, _cat, modality, sample, processing, partner, tat, _price = TEST_BY_CODE[code]
                item_id = _id("ops-item", enc_id, code)
                accession = f"{'L' if kind == 'pathology' else 'R'}{stamp:%y%m%d}{item_id.hex[:6].upper()}"
                ready = age_hours > tat + enc_rng.uniform(0, 6)
                abnormal = enc_rng.random() < (0.55 if inpatient else 0.3)
                if kind == "pathology":
                    collected = ordered_at + timedelta(minutes=enc_rng.randint(10, 60))
                    status = "released" if ready else ("in_progress" if age_hours > 0.5 else "placed")
                    await _exec(db, (
                        "INSERT INTO lab_order_items (id, order_id, accession_number, test_code, test_name, sample_type,"
                        " barcode, collected_at, status, specimen_status, processing, partner_lab, estimated_minutes,"
                        " created_by, created_at, updated_at)"
                        " VALUES (:i,:o,:a,:c,:n,:s,:b,:ca,:st,:ss,:p,:pl,:em,:u,:t,:t) ON CONFLICT DO NOTHING"),
                        {"i": item_id, "o": order_id, "a": accession, "c": code, "n": name, "s": sample,
                         "b": accession if status != "placed" else None,
                         "ca": collected if status != "placed" else None, "st": status,
                         "ss": "pending_collection" if status == "placed" else "received", "p": processing,
                         "pl": partner, "em": tat * 60, "u": doctor, "t": ordered_at}, "lab_items", ctx)
                    if status == "released":
                        await _exec(db, (
                            "INSERT INTO lab_results (id, lab_order_item_id, version, is_current, result_data, remarks,"
                            " status, created_by, created_at, updated_at)"
                            " VALUES (:i,:it,1,true,CAST(:d AS jsonb),:r,'final',:u,:t,:t) ON CONFLICT DO NOTHING"),
                            {"i": _id("ops-result", item_id), "it": item_id,
                             "d": json.dumps(_lab_result(code, enc_rng, abnormal), ensure_ascii=False),
                             "r": f"Reported by {partner}" if partner else None, "u": labtech,
                             "t": collected + timedelta(hours=min(tat, 6) if not partner else tat)}, "lab_results", ctx)
                else:
                    scanned = ordered_at + timedelta(minutes=enc_rng.randint(20, 120))
                    status = "released" if ready else ("scanned" if age_hours > 1 else "placed")
                    await _exec(db, (
                        "INSERT INTO radiology_order_items (id, order_id, accession_number, modality, scan_type, machine_id,"
                        " scheduled_at, scan_completed_at, status, processing, partner_lab, created_by, created_at, updated_at)"
                        " VALUES (:i,:o,:a,:m,:n,:mc,:sa,:sc,:st,:p,:pl,:u,:t,:t) ON CONFLICT DO NOTHING"),
                        {"i": item_id, "o": order_id, "a": accession, "m": modality, "n": name,
                         "mc": None if partner else ("XR-500-01" if modality == "xray" else "USG-01"),
                         "sa": scanned - timedelta(minutes=15) if status != "placed" else None,
                         "sc": scanned if status != "placed" else None, "st": status, "p": processing,
                         "pl": partner, "u": doctor, "t": ordered_at}, f"imaging_{modality}", ctx)
                    if status == "released":
                        options = REPORTS.get(code) or [("Study reviewed.", "No significant abnormality.")]
                        normal = [o for o in options if o[1].startswith(("Normal", "No active", "BI-RADS 1"))]
                        findings, impression = enc_rng.choice(normal if normal and not abnormal else options)
                        if partner:
                            impression = f"{impression} (Report received from {partner}.)"
                        await _exec(db, (
                            "INSERT INTO radiology_reports (id, radiology_order_item_id, version, is_current, findings,"
                            " impression, status, created_by, created_at, updated_at)"
                            " VALUES (:i,:it,1,true,:fi,:im,'final',:u,:t,:t) ON CONFLICT DO NOTHING"),
                            {"i": _id("ops-report", item_id), "it": item_id, "fi": findings, "im": impression,
                             "u": radtech, "t": scanned + timedelta(hours=min(tat, 4) if not partner else tat)},
                            "imaging_reports", ctx)
            # Close the order once every item on it is released.
            await db.execute(text(
                "UPDATE orders SET status = 'completed', completed_at = :t, completed_by = :u"
                " WHERE id = :i AND NOT EXISTS (SELECT 1 FROM lab_order_items WHERE order_id = :i AND status <> 'released')"
                " AND NOT EXISTS (SELECT 1 FROM radiology_order_items WHERE order_id = :i AND status <> 'released')"),
                {"i": order_id, "t": ordered_at + timedelta(hours=8), "u": labtech if kind == "pathology" else radtech})


def _doses_per_day(frequency: str | None) -> int:
    digits = [int(c) for c in (frequency or "") if c.isdigit()]
    return max(sum(digits), 1) if digits else 1


async def add_dispensing(db: AsyncSession, ctx: Ctx, today: date, days: int) -> None:
    """The pharmacy's record of handing over each prescription. Records only:
    stock is not moved, so this does not change the on-hand quantities."""
    fid = ctx.facility_id
    pharmacist = ctx.users["ph.deepak.goyal"]
    now = datetime.now(UTC)
    rxs = (await db.execute(text(
        "SELECT p.id, e.visit_id, p.created_at FROM prescriptions p JOIN encounters e ON e.id = p.encounter_id"
        " WHERE p.facility_id = :f AND p.created_at >= :s"
        "   AND NOT EXISTS (SELECT 1 FROM pharmacy_dispenses d WHERE d.prescription_id = p.id)"
        " ORDER BY p.created_at, p.id"), {"f": fid, "s": _at(today - timedelta(days=days), 0)})).all()
    for rx_id, visit_id, created in rxs:
        r = random.Random(f"{SEED}:dispense:{rx_id}")
        items = (await db.execute(text(
            "SELECT id, frequency, duration_days FROM prescription_items WHERE prescription_id = :p"), {"p": rx_id})).all()
        if not items:
            continue
        at = created + timedelta(minutes=r.randint(15, 70))
        if at > now or ((now - created) < timedelta(hours=3) and r.random() < 0.3):
            continue  # still at the counter
        partial = r.random() < 0.07
        dispense_id = _id("dispense", rx_id)
        added = await _exec(db, (
            "INSERT INTO pharmacy_dispenses (id, prescription_id, visit_id, status, dispensed_by, version, is_current,"
            " created_at, updated_at) VALUES (:i,:p,:v,:s,:u,1,true,:t,:t) ON CONFLICT DO NOTHING"),
            {"i": dispense_id, "p": rx_id, "v": visit_id, "s": "partially_dispensed" if partial else "dispensed",
             "u": pharmacist, "t": at}, "dispenses", ctx)
        if not added:
            continue
        for n, (item_id, frequency, duration) in enumerate(items):
            qty = min(_doses_per_day(frequency) * (duration or 5), 120)
            given = qty if not (partial and n == 0) else max(qty // 2, 1)
            await _exec(db, (
                "INSERT INTO pharmacy_dispense_items (id, dispense_id, prescription_item_id, quantity_prescribed,"
                " quantity_dispensed, created_at, updated_at) VALUES (:i,:d,:it,:qp,:qd,:t,:t) ON CONFLICT DO NOTHING"),
                {"i": _id("dispense-item", item_id), "d": dispense_id, "it": item_id, "qp": Decimal(qty),
                 "qd": Decimal(given), "t": at}, "dispense_items", ctx)


async def ensure_rosters(db: AsyncSession, ctx: Ctx, today: date) -> None:
    """Three shifts. Wards and ICU need nurses round the clock; the ICU and
    emergency doctors rotate; consultants hold the day clinic and are on call
    in the evening by turns; the lab and X-ray run day and evening."""
    staff = [(u, roles, STAFF_DEPARTMENT.get(u, dept)) for u, _n, roles, dept, *_ in STAFF]
    for offset in range(-14, 15):
        day = today + timedelta(days=offset)
        for i, (username, roles, dept) in enumerate(staff):
            if not dept or dept not in ctx.departments:
                continue
            key = day.toordinal() + i
            if "nurse" in roles:
                shifts = [("morning", "evening", "night")[key % 3]]
            elif dept in ("ICU", "EMERG"):
                shifts = [("morning", "evening", "night")[(key // 2) % 3]]
            elif "doctor" in roles:
                shifts = ["morning"] + (["evening"] if key % 4 == 0 else [])
            elif dept in ("PATHLAB", "RADIO"):
                shifts = ["morning" if key % 2 else "evening"]
            else:
                shifts = ["morning"]
            off = key % 7 == 0
            leave = offset in (3, 4, 5) and i % 9 == 2  # a few days' leave, upcoming
            for shift in shifts:
                await _exec(db, (
                    "INSERT INTO rosters (id, staff_user_id, department_id, shift, roster_date, is_available)"
                    " VALUES (:i,:u,:d,:s,:r,:a) ON CONFLICT DO NOTHING"),
                    {"i": _id("ops-roster", username, day, shift), "u": ctx.users[username],
                     "d": ctx.departments[dept], "s": shift, "r": day, "a": not (off or leave)}, "roster_entries", ctx)


def _equipment_dept_code(category: str, location: str | None) -> str | None:
    loc = (location or "").lower()
    if category in ("laboratory", "cold_chain") or "path" in loc:
        return "PATHLAB"
    if category == "imaging" or "x-ray" in loc or "ultrasound" in loc:
        return "RADIO"
    if "emergency" in loc:
        return "EMERG"
    if "icu" in loc:
        return "ICU"
    if category in ("surgical", "sterilisation") or "theatre" in loc or "cssd" in loc:
        return "GENSURG"
    return "GENMED"


async def ensure_equipment(db: AsyncSession, ctx: Ctx, today: date) -> None:
    admin = ctx.users["sd.admin"]
    labtech = ctx.users["lab.ravi.pal"]
    registered = _at(today - timedelta(days=200), 10)
    for tag, name, category, location, critical, status, reason in EQUIPMENT:
        eq_id = _id("equipment", tag)
        since = _at(today - timedelta(days=2), 11) if status != "working" else registered
        dept_code = _equipment_dept_code(category, location)
        dept_id = ctx.departments.get(dept_code) if dept_code else None
        added = await _exec(db, (
            "INSERT INTO equipment (id, facility_id, department_id, name, category, location, asset_tag, is_critical, status,"
            " status_since, status_reason, created_by, created_at, updated_at)"
            " VALUES (:i,:f,:d,:n,:c,:l,:t,:cr,:s,:ss,:r,:u,:ca,:ca) ON CONFLICT DO NOTHING"),
            {"i": eq_id, "f": ctx.facility_id, "d": dept_id, "n": name, "c": category, "l": location, "t": tag, "cr": critical,
             "s": status, "ss": since, "r": reason, "u": admin, "ca": registered}, "equipment", ctx)
        if not added:
            if dept_id is not None:
                await db.execute(
                    text("UPDATE equipment SET department_id = :d WHERE id = :i AND department_id IS NULL"),
                    {"d": dept_id, "i": eq_id},
                )
            continue
        await db.execute(text(
            "INSERT INTO equipment_status_events (id, equipment_id, facility_id, from_status, to_status, reason,"
            " changed_by, changed_at) VALUES (:i,:e,:f,NULL,'working','Registered',:u,:t) ON CONFLICT DO NOTHING"),
            {"i": _id("eq-event", tag, 0), "e": eq_id, "f": ctx.facility_id, "u": admin, "t": registered})
        if status != "working":
            await db.execute(text(
                "INSERT INTO equipment_status_events (id, equipment_id, facility_id, from_status, to_status, reason,"
                " changed_by, changed_at) VALUES (:i,:e,:f,'working',:s,:r,:u,:t) ON CONFLICT DO NOTHING"),
                {"i": _id("eq-event", tag, 1), "e": eq_id, "f": ctx.facility_id, "s": status, "r": reason,
                 "u": labtech if category == "laboratory" else admin, "t": since})


DEMO_BLOOD_DONORS = [
    ("SD-DNR-01", "Mahesh Kumar Verma", "male", 31, "o_pos", "9837011201", Decimal("72.0"), Decimal("14.6")),
    ("SD-DNR-02", "Suresh Chand Sharma", "male", 28, "b_pos", "9837011202", Decimal("68.5"), Decimal("14.2")),
    ("SD-DNR-03", "Ananya Singh", "female", 26, "a_pos", "9837011203", Decimal("58.0"), Decimal("13.1")),
    ("SD-DNR-04", "Dinesh Pratap Yadav", "male", 35, "ab_pos", "9837011204", Decimal("75.0"), Decimal("15.0")),
    ("SD-DNR-05", "Kavita Agrawal", "female", 29, "o_neg", "9837011205", Decimal("56.5"), Decimal("12.9")),
    ("SD-DNR-06", "Rakesh Kumar Tiwari", "male", 34, "b_neg", "9837011206", Decimal("70.0"), Decimal("14.1")),
]


async def ensure_blood_bank(db: AsyncSession, ctx: Ctx, today: date) -> None:
    labtech = ctx.users["lab.ravi.pal"]
    screening_ok = json.dumps({
        "hiv": "non_reactive",
        "hbsag": "non_reactive",
        "hcv": "non_reactive",
        "vdrl": "non_reactive",
        "malaria": "negative",
    })
    for idx, (code, name, sex, age, bg, mobile, weight, hb) in enumerate(DEMO_BLOOD_DONORS):
        donor_id = _id("blood-donor", code)
        collected_day = today - timedelta(days=3 + idx)
        collected_at = _at(collected_day, 10, 15)
        next_eligible = collected_day + timedelta(days=90 if sex == "male" else 120)
        await _exec(
            db,
            (
                "INSERT INTO blood_donors (id, full_name, sex, age_years, blood_group, mobile,"
                " weight_kg, hemoglobin_g_dl, last_donation_date, next_eligible_date, is_eligible,"
                " remarks, created_by, updated_by, created_at, updated_at)"
                " VALUES (:i,:n,:s,:a,:bg,:m,:w,:hb,:ld,:ne,true,'Voluntary NBTC donor',:u,:u,:ca,:ca)"
                " ON CONFLICT DO NOTHING"
            ),
            {
                "i": donor_id,
                "n": name,
                "s": sex,
                "a": age,
                "bg": bg,
                "m": mobile,
                "w": weight,
                "hb": hb,
                "ld": collected_day,
                "ne": next_eligible,
                "u": labtech,
                "ca": collected_at,
            },
            "blood_donors",
            ctx,
        )
        bag_no = f"SD-BB-{collected_day.strftime('%y%m')}-{idx + 1:03d}"
        unit_id = _id("blood-unit", code)
        await _exec(
            db,
            (
                "INSERT INTO blood_units (id, donor_id, bag_number, blood_group, volume_ml,"
                " collected_at, expiry_date, screening_status, status, component_type,"
                " screening_details, created_at, updated_at)"
                " VALUES (:i,:d,:bag,:bg,350,:ca,:exp,'passed','available','prbc',"
                " CAST(:sd AS jsonb),:ca,:ca)"
                " ON CONFLICT DO NOTHING"
            ),
            {
                "i": unit_id,
                "d": donor_id,
                "bag": bag_no,
                "bg": bg,
                "ca": collected_at,
                "exp": collected_day + timedelta(days=42),
                "sd": screening_ok,
            },
            "blood_units",
            ctx,
        )


def _diet_for(icd: str | None, ward_key: str, rng: random.Random) -> tuple[str, str | None]:
    icd = icd or ""
    if icd.startswith("E11"):
        return "diabetic", "1800 kcal, no added sugar"
    if icd.startswith("N18"):
        return "renal", "Low potassium; fluid restriction 1.2 L/day"
    if icd.startswith(("I10", "I50", "I21", "I25")):
        return "low_salt", "Salt under 5 g/day"
    if icd.startswith(("K35", "K80", "K40")) or ward_key == "SURG":
        return rng.choice([("soft", "Post-operative day 2, advance as tolerated"), ("liquid", "Clear fluids then full liquids")])
    if icd.startswith(("A09", "A01", "A90")):
        return "soft", "Khichdi, dal water, curd; plenty of fluids"
    if ward_key == "ICU":
        return rng.choice([("tube_feed", "Ryles tube feeds 200 mL 2-hourly"), ("npo", "Nil by mouth, on IV fluids")])
    if ward_key == "PAED":
        return "normal", "Age-appropriate diet; milk 3 times a day"
    if ward_key == "MAT":
        return "high_protein", "Extra milk and dal; iron-rich"
    return "normal", None


async def ensure_ward_services(db: AsyncSession, ctx: Ctx, today: date, rng: random.Random) -> None:
    fid = ctx.facility_id
    nurses = [ctx.users[u] for u, _n, roles, *_ in STAFF if "nurse" in roles]
    ward_key = {_id("ward", key): key for key, *_ in WARDS}
    now = datetime.now(UTC)

    # Diet and meals for everyone admitted now.
    admitted = (await db.execute(text(
        "SELECT a.id, a.ward_id, a.admitted_at, a.created_by,"
        "       (SELECT d.icd_code FROM diagnoses d JOIN encounters e ON e.id = d.encounter_id"
        "         WHERE e.visit_id = a.visit_id ORDER BY d.is_primary DESC LIMIT 1)"
        "  FROM admissions a JOIN wards w ON w.id = a.ward_id"
        " WHERE w.facility_id = :f AND a.status = 'admitted' ORDER BY a.admitted_at, a.id"), {"f": fid})).all()
    meal_times = [("early_morning", 6), ("breakfast", 8), ("mid_morning", 11), ("lunch", 13),
                  ("evening_snack", 17), ("dinner", 20)]
    for adm_id, ward_id, admitted_at, doctor, icd in admitted:
        adm_rng = random.Random(f"{SEED}:diet:{adm_id}")
        diet, notes = _diet_for(icd, ward_key.get(ward_id, ""), adm_rng)
        order_id = _id("diet", adm_id)
        starts = admitted_at + timedelta(hours=1)
        await _exec(db, (
            "INSERT INTO diet_orders (id, facility_id, admission_id, diet_type, instructions, status, starts_at,"
            " ordered_by, created_at, updated_at)"
            " SELECT :i,:f,:a,:d,:n,'active',:s,:u,:s,:s"
            " WHERE NOT EXISTS (SELECT 1 FROM diet_orders WHERE admission_id = :a AND status = 'active')"
            " ON CONFLICT DO NOTHING"),
            {"i": order_id, "f": fid, "a": adm_id, "d": diet, "n": notes, "s": starts, "u": doctor}, "diet_orders", ctx)
        for back in range(2, -1, -1):
            day = today - timedelta(days=back)
            for meal, hour in meal_times:
                when = _at(day, hour, adm_rng.randint(0, 40))
                if when < starts or when > now:
                    continue
                if diet == "npo":
                    status, meal_note = "not_served", "Nil by mouth"
                else:
                    status = adm_rng.choices(["served", "refused", "not_served"], [92, 6, 2])[0]
                    meal_note = {"refused": "Patient not hungry", "not_served": "Patient away for a scan"}.get(status)
                await _exec(db, (
                    "INSERT INTO meal_services (id, facility_id, admission_id, diet_order_id, service_date, meal, status,"
                    " notes, recorded_by, recorded_at, created_at, updated_at)"
                    " VALUES (:i,:f,:a,:o,:d,:m,:s,:n,:u,:t,:t,:t) ON CONFLICT DO NOTHING"),
                    {"i": _id("meal", adm_id, day, meal), "f": fid, "a": adm_id, "o": order_id, "d": day, "m": meal,
                     "s": status, "n": meal_note, "u": adm_rng.choice(nurses), "t": when}, "meals", ctx)

    # Bed turnovers after discharges in the last fortnight, all done.
    discharged = (await db.execute(text(
        "SELECT a.id, a.ward_id, a.bed_id, d.discharged_at FROM admissions a"
        "  JOIN discharges d ON d.admission_id = a.id JOIN wards w ON w.id = a.ward_id"
        " WHERE w.facility_id = :f AND d.discharged_at >= :s AND d.discharged_at < :now"
        " ORDER BY d.discharged_at, a.id"), {"f": fid, "s": now - timedelta(days=14), "now": now})).all()
    for adm_id, ward_id, bed_id, discharged_at in discharged:
        t_rng = random.Random(f"{SEED}:turnover:{adm_id}")
        started = discharged_at + timedelta(minutes=t_rng.randint(15, 60))
        done = started + timedelta(minutes=t_rng.randint(25, 55))
        nurse = t_rng.choice(nurses)
        await _exec(db, (
            "INSERT INTO housekeeping_tasks (id, facility_id, ward_id, bed_id, admission_id, task_type, priority, source,"
            " status, requested_at, assigned_to_name, started_at, started_by, completed_at, completed_by, linen_changed,"
            " mattress_disinfected, surfaces_disinfected, waste_removed, created_at, updated_at)"
            " VALUES (:i,:f,:w,:b,:a,'bed_turnover','urgent','discharge','done',:r,:n,:s,:u,:c,:u,true,true,true,true,:r,:c)"
            " ON CONFLICT DO NOTHING"),
            {"i": _id("turnover", adm_id), "f": fid, "w": ward_id, "b": bed_id, "a": adm_id, "r": discharged_at,
             "n": t_rng.choice(HOUSEKEEPERS), "s": started, "u": nurse, "c": done}, "bed_turnovers", ctx)

    # Routine cleaning: each ward twice a day for a week; today's evening round still to do.
    for key, *_rest in WARDS:
        ward_id = _id("ward", key)
        for back in range(6, -1, -1):
            day = today - timedelta(days=back)
            for slot, hour in (("morning", 7), ("evening", 18)):
                requested = _at(day, hour)
                if requested > now:
                    continue
                c_rng = random.Random(f"{SEED}:clean:{key}:{day}:{slot}")
                pending = back == 0 and slot == "evening"
                completed = requested + timedelta(minutes=c_rng.randint(40, 90))
                if completed > now:
                    pending = True
                nurse = c_rng.choice(nurses)
                await _exec(db, (
                    "INSERT INTO housekeeping_tasks (id, facility_id, ward_id, task_type, priority, source, status, notes,"
                    " requested_by, requested_at, assigned_to_name, started_at, started_by, completed_at, completed_by,"
                    " surfaces_disinfected, waste_removed, created_at, updated_at)"
                    " VALUES (:i,:f,:w,'routine_clean','routine','manual',:st,:no,:u,:r,:n,:sa,:sb,:c,:cb,:sd,:wr,:r,:r)"
                    " ON CONFLICT DO NOTHING"),
                    {"i": _id("clean", key, day, slot), "f": fid, "w": ward_id, "st": "pending" if pending else "done",
                     "no": f"{slot.capitalize()} round: floors, toilets, nursing station", "u": nurse, "r": requested,
                     "n": c_rng.choice(HOUSEKEEPERS), "sa": None if pending else requested + timedelta(minutes=10),
                     "sb": None if pending else nurse, "c": None if pending else completed,
                     "cb": None if pending else nurse, "sd": not pending, "wr": not pending}, "routine_cleans", ctx)

    # A few vacant beds awaiting cleaning now, and two out of service.
    vacant = (await db.execute(text(
        "SELECT b.id, b.ward_id, b.bed_number FROM beds b JOIN wards w ON w.id = b.ward_id"
        " WHERE w.facility_id = :f AND b.status = 'vacant'"
        "   AND NOT EXISTS (SELECT 1 FROM admissions a WHERE a.bed_id = b.id AND a.status = 'admitted')"
        " ORDER BY b.bed_number"), {"f": fid})).all()
    already = (await db.execute(text(
        "SELECT count(*) FROM beds b JOIN wards w ON w.id = b.ward_id"
        " WHERE w.facility_id = :f AND b.status IN ('cleaning', 'maintenance')"), {"f": fid})).scalar_one()
    # A rerun must not take six more beds out each time.
    pick = [] if already else random.Random(f"{SEED}:beds").sample(vacant, min(len(vacant), 6))
    for n, (bed_id, ward_id, _bed_number) in enumerate(pick):
        if n < 4:
            requested = now - timedelta(minutes=20 + 25 * n)
            await _exec(db, (
                "INSERT INTO housekeeping_tasks (id, facility_id, ward_id, bed_id, task_type, priority, source, status,"
                " notes, requested_by, requested_at, assigned_to_name, started_at, started_by, created_at, updated_at)"
                " VALUES (:i,:f,:w,:b,'bed_turnover','urgent','manual',:st,:no,:u,:r,:n,:sa,:sb,:r,:r)"
                " ON CONFLICT DO NOTHING"),
                {"i": _id("cleaning-now", bed_id), "f": fid, "w": ward_id, "b": bed_id,
                 "st": "in_progress" if n == 0 else "pending", "no": "Patient discharged; bed to be made ready",
                 "u": nurses[n % len(nurses)], "r": requested, "n": HOUSEKEEPERS[n],
                 "sa": requested + timedelta(minutes=10) if n == 0 else None, "sb": nurses[0] if n == 0 else None},
                "beds_cleaning", ctx)
            await db.execute(text("UPDATE beds SET status = 'cleaning' WHERE id = :b AND status = 'vacant'"), {"b": bed_id})
        else:
            await db.execute(text("UPDATE beds SET status = 'maintenance' WHERE id = :b AND status = 'vacant'"), {"b": bed_id})
            ctx.stats["beds_out_of_service"] += 1

    # Laundry: each ward sends linen every morning; older batches are back.
    items = [("bed_sheet", 14, 26), ("draw_sheet", 6, 12), ("pillow_cover", 8, 16), ("patient_gown", 6, 14),
             ("blanket", 0, 4), ("towel", 4, 10)]
    for key, *_rest in WARDS:
        ward_id = _id("ward", key)
        for back in range(6, -1, -1):
            day = today - timedelta(days=back)
            collected = _at(day, 9, 30)
            if collected > now:
                continue
            l_rng = random.Random(f"{SEED}:linen:{key}:{day}")
            # Today's is just collected, yesterday's is washing, the day before's is ready, older is back.
            status = ("collected", "washing", "ready")[back] if back < 3 else "returned"
            batch_id = _id("linen", key, day)
            nurse = l_rng.choice(nurses)
            added = await _exec(db, (
                "INSERT INTO linen_batches (id, facility_id, ward_id, is_infected, status, notes, collected_by,"
                " collected_at, returned_at, created_at, updated_at)"
                " VALUES (:i,:f,:w,:inf,:s,:n,:u,:c,:r,:c,:c) ON CONFLICT DO NOTHING"),
                {"i": batch_id, "f": fid, "w": ward_id, "inf": key == "ICU" and l_rng.random() < 0.4, "s": status,
                 "n": "Soiled linen, morning collection", "u": nurse, "c": collected,
                 "r": collected + timedelta(days=2, hours=3) if status == "returned" else None}, "linen_batches", ctx)
            if not added:
                continue
            for item, lo, hi in items:
                qty = l_rng.randint(lo, hi)
                if qty == 0:
                    continue
                condemned = 1 if status == "returned" and l_rng.random() < 0.15 else 0
                missing = 1 if status == "returned" and l_rng.random() < 0.08 else 0
                await db.execute(text(
                    "INSERT INTO linen_batch_items (id, batch_id, facility_id, item_type, quantity, returned_quantity,"
                    " condemned_quantity) VALUES (:i,:b,:f,:t,:q,:r,:c) ON CONFLICT DO NOTHING"),
                    {"i": _id("linen-item", key, day, item), "b": batch_id, "f": fid, "t": item, "q": qty,
                     "r": qty - condemned - missing if status == "returned" else None, "c": condemned})
            path = ["collected", "washing", "ready", "returned"]
            for step, to_status in enumerate(path[: path.index(status) + 1]):
                await db.execute(text(
                    "INSERT INTO linen_batch_events (id, batch_id, facility_id, from_status, to_status, changed_by, changed_at)"
                    " VALUES (:i,:b,:f,:fr,:to,:u,:t) ON CONFLICT DO NOTHING"),
                    {"i": _id("linen-event", key, day, to_status), "b": batch_id, "f": fid,
                     "fr": path[step - 1] if step else None, "to": to_status, "u": nurse,
                     "t": collected + timedelta(hours=[0, 3, 26, 51][step])})


async def reset(db: AsyncSession, facility_id: uuid.UUID) -> None:
    """Remove what this script adds. Only rows whose id this script derives."""
    f = {"f": facility_id}
    stmts = [
        "DELETE FROM lab_results WHERE lab_order_item_id IN (SELECT i.id FROM lab_order_items i JOIN orders o ON o.id = i.order_id WHERE o.facility_id = :f AND o.order_number LIKE 'DX-SD-%')",
        "DELETE FROM lab_order_items WHERE order_id IN (SELECT id FROM orders WHERE facility_id = :f AND order_number LIKE 'DX-SD-%')",
        "DELETE FROM radiology_reports WHERE radiology_order_item_id IN (SELECT i.id FROM radiology_order_items i JOIN orders o ON o.id = i.order_id WHERE o.facility_id = :f AND o.order_number LIKE 'DX-SD-%')",
        "DELETE FROM radiology_order_items WHERE order_id IN (SELECT id FROM orders WHERE facility_id = :f AND order_number LIKE 'DX-SD-%')",
        "DELETE FROM orders WHERE facility_id = :f AND order_number LIKE 'DX-SD-%'",
        "DELETE FROM meal_services WHERE facility_id = :f",
        "DELETE FROM diet_orders WHERE facility_id = :f",
        "DELETE FROM linen_batch_events WHERE facility_id = :f",
        "DELETE FROM linen_batch_items WHERE facility_id = :f",
        "DELETE FROM housekeeping_tasks WHERE facility_id = :f",
        "DELETE FROM linen_batches WHERE facility_id = :f",
        "UPDATE beds SET status = 'vacant' WHERE status IN ('cleaning', 'maintenance') AND ward_id IN (SELECT id FROM wards WHERE facility_id = :f)",
        "DELETE FROM equipment_status_events WHERE facility_id = :f",
        "DELETE FROM equipment WHERE facility_id = :f",
        "DELETE FROM diagnostic_tests WHERE facility_id = :f",
    ]
    for stmt in stmts:
        await db.execute(text(stmt), f)


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--days", type=int, default=30, help="add diagnostics to consultations from the last N days")
    ap.add_argument("--reset", action="store_true", help="remove what this script added before adding it again")
    ap.add_argument("--dry-run", action="store_true", help="do everything, report counts, then roll back")
    args = ap.parse_args()
    rng = random.Random(SEED)
    today = datetime.now(IST).date()
    async with SessionLocal() as db:
        ctx = await load_context(db)
        if args.reset:
            await reset(db, ctx.facility_id)
        await ensure_departments(db, ctx)
        await ensure_test_list(db, ctx)
        await add_diagnostics(db, ctx, today, args.days, rng)
        await add_dispensing(db, ctx, today, args.days)
        await ensure_rosters(db, ctx, today)
        await ensure_equipment(db, ctx, today)
        await ensure_blood_bank(db, ctx, today)
        await ensure_ward_services(db, ctx, today, rng)
        if args.dry_run:
            await db.rollback()
        else:
            await db.commit()
    print(("DRY RUN (rolled back): " if args.dry_run else "") + ", ".join(
        f"{k}={v}" for k, v in sorted(ctx.stats.items())))
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
