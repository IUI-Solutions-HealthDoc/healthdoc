"""Curated Indian hospital brand-to-molecule resolver for pharmacy items.

Maps common Indian brand names (e.g. LANTUS, ALLEGRA 120MG, INJ ACIVIR 500,
DOLO 650) to `(generic_name, strength, ingredient_code)` using WHO ATC level-5
codes so allergy checks, generic search, drug-interaction screening, and
same-ingredient alternative suggestions work out of the box even when a
hospital imports a brand-only pharmacy inventory spreadsheet.
"""
from __future__ import annotations

import re

# (brand_prefix_or_token_uppercase, generic_name, who_atc_level5)
INDIAN_BRAND_FORMULARY: tuple[tuple[str, str, str], ...] = (
    # Insulins & antidiabetics
    ("LANTUS", "Insulin glargine", "A10AE04"),
    ("BASALOG", "Insulin glargine", "A10AE04"),
    ("GLARITUS", "Insulin glargine", "A10AE04"),
    ("TOUJEO", "Insulin glargine", "A10AE04"),
    ("ACTRAPID", "Insulin human (soluble)", "A10AB01"),
    ("HUMINSULIN R", "Insulin human (soluble)", "A10AB01"),
    ("MIXTARD", "Insulin human (biphasic 30/70)", "A10AD01"),
    ("NOVORAPID", "Insulin aspart", "A10AB05"),
    ("HUMALOG", "Insulin lispro", "A10AB04"),
    ("APIDRA", "Insulin glulisine", "A10AB06"),
    ("TRESIBA", "Insulin degludec", "A10AE06"),
    ("GLYCOMET", "Metformin", "A10BA02"),
    ("GLUCOPHAGE", "Metformin", "A10BA02"),
    ("METFORMIN", "Metformin", "A10BA02"),
    ("JANUMET", "Sitagliptin + Metformin", "A10BD07"),
    ("ISTAMET", "Sitagliptin + Metformin", "A10BD07"),
    ("JANUVIA", "Sitagliptin", "A10BH01"),
    ("GALVUS", "Vildagliptin", "A10BH02"),
    ("AMARYL", "Glimepiride", "A10BB12"),
    ("GLIMY", "Glimepiride", "A10BB12"),
    ("SOLOSA", "Glimepiride", "A10BB12"),
    ("FORXIGA", "Dapagliflozin", "A10BK01"),
    ("JARDIANCE", "Empagliflozin", "A10BK03"),
    ("TENELIGLIPTIN", "Teneligliptin", "A10BH08"),
    ("VOGLIBOSE", "Voglibose", "A10BF03"),
    # Antihistamines & respiratory
    ("ALLEGRA", "Fexofenadine", "R06AX26"),
    ("FEXOFENADINE", "Fexofenadine", "R06AX26"),
    ("CETZINE", "Cetirizine", "R06AE07"),
    ("OKACET", "Cetirizine", "R06AE07"),
    ("CETIRIZINE", "Cetirizine", "R06AE07"),
    ("LEVOZET", "Levocetirizine", "R06AE09"),
    ("XYZAL", "Levocetirizine", "R06AE09"),
    ("LEVOCETIRIZINE", "Levocetirizine", "R06AE09"),
    ("MONTAIR", "Montelukast", "R03DC03"),
    ("MONTEK", "Montelukast", "R03DC03"),
    ("MONTELUKAST", "Montelukast", "R03DC03"),
    ("ATARAX", "Hydroxyzine", "N05BB01"),
    ("AVIL", "Pheniramine", "R06AB05"),
    ("ASCORIL", "Salbutamol + Bromhexine + Guaifenesin", "R05CA10"),
    ("DUOLIN", "Levosalbutamol + Ipratropium", "R03AL02"),
    ("BUDECORT", "Budesonide", "R03BA02"),
    ("FORACORT", "Budesonide + Formoterol", "R03AK07"),
    ("SEROFLO", "Fluticasone + Salmeterol", "R03AK06"),
    ("ASTHALIN", "Salbutamol", "R03AC02"),
    ("LEVOLIN", "Levosalbutamol", "R03AC02"),
    ("DERIPHYLLIN", "Etofylline + Theophylline", "R03DA54"),
    ("MUCOMIX", "Acetylcysteine", "R05CB01"),
    ("NACFIL", "Acetylcysteine", "R05CB01"),
    # Antivirals, antibiotics & antifungals
    ("ACIVIR", "Aciclovir", "J05AB01"),
    ("ZOVIRAX", "Aciclovir", "J05AB01"),
    ("ACICLOVIR", "Aciclovir", "J05AB01"),
    ("AUGMENTIN", "Amoxicillin + Clavulanic acid", "J01CR02"),
    ("CLAVAM", "Amoxicillin + Clavulanic acid", "J01CR02"),
    ("MOXIKIND", "Amoxicillin + Clavulanic acid", "J01CR02"),
    ("MOX", "Amoxicillin", "J01CA04"),
    ("AMOXICILLIN", "Amoxicillin", "J01CA04"),
    ("AZEE", "Azithromycin", "J01FA10"),
    ("AZITHRAL", "Azithromycin", "J01FA10"),
    ("AZITHROMYCIN", "Azithromycin", "J01FA10"),
    ("MONOCEF", "Ceftriaxone", "J01DD04"),
    ("CEFTRIAXONE", "Ceftriaxone", "J01DD04"),
    ("TAXIM", "Cefotaxime", "J01DD01"),
    ("CEFTUM", "Cefuroxime", "J01DC02"),
    ("ZIFI", "Cefixime", "J01DD08"),
    ("TAXIM-O", "Cefixime", "J01DD08"),
    ("PIPTAZ", "Piperacillin + Tazobactam", "J01CR05"),
    ("TAZACT", "Piperacillin + Tazobactam", "J01CR05"),
    ("MERONEM", "Meropenem", "J01DH02"),
    ("MEROPENEM", "Meropenem", "J01DH02"),
    ("CIPRO", "Ciprofloxacin", "J01MA02"),
    ("CIPLOX", "Ciprofloxacin", "J01MA02"),
    ("OFLOX", "Ofloxacin", "J01MA01"),
    ("LEVOFLOX", "Levofloxacin", "J01MA12"),
    ("METROGYL", "Metronidazole", "J01XD01"),
    ("FLAGYL", "Metronidazole", "J01XD01"),
    ("DOXY", "Doxycycline", "J01AA02"),
    ("AMIKACIN", "Amikacin", "J01GB06"),
    ("GENTAMICIN", "Gentamicin", "J01GB03"),
    ("FORCAN", "Fluconazole", "J02AC01"),
    ("FLUCONAZOLE", "Fluconazole", "J02AC01"),
    # Analgesics, antipyretics & NSAIDs
    ("DOLO", "Paracetamol", "N02BE01"),
    ("CALPOL", "Paracetamol", "N02BE01"),
    ("CROCIN", "Paracetamol", "N02BE01"),
    ("PACIMOL", "Paracetamol", "N02BE01"),
    ("PARACETAMOL", "Paracetamol", "N02BE01"),
    ("COMBIFLAM", "Ibuprofen + Paracetamol", "M01AE51"),
    ("BRUFEN", "Ibuprofen", "M01AE01"),
    ("ZERODOL", "Aceclofenac", "M01AB16"),
    ("VOVERAN", "Diclofenac", "M01AB05"),
    ("DYNAPAR", "Diclofenac", "M01AB05"),
    ("DICLOFENAC", "Diclofenac", "M01AB05"),
    ("MEFTAL", "Mefenamic acid", "M01AG01"),
    ("DROTIN", "Drotaverine", "A03AD02"),
    ("BUSCOPAN", "Hyoscine butylbromide", "A03BB01"),
    ("TRAMAZAC", "Tramadol", "N02AX02"),
    ("ULTRACET", "Tramadol + Paracetamol", "N02AJ13"),
    # GI, PPIs, antiemetics & enzymes
    ("PANTOP", "Pantoprazole", "A02BC02"),
    ("PAN 40", "Pantoprazole", "A02BC02"),
    ("PAN-D", "Pantoprazole + Domperidone", "A02BC02"),
    ("PAN D", "Pantoprazole + Domperidone", "A02BC02"),
    ("PANTOCID", "Pantoprazole", "A02BC02"),
    ("PANTOPRAZOLE", "Pantoprazole", "A02BC02"),
    ("OMEZ", "Omeprazole", "A02BC01"),
    ("OMEPRAZOLE", "Omeprazole", "A02BC01"),
    ("RABICIP", "Rabeprazole", "A02BC04"),
    ("RAZO", "Rabeprazole", "A02BC04"),
    ("SOMPRAZ", "Esomeprazole", "A02BC05"),
    ("NEXPRO", "Esomeprazole", "A02BC05"),
    ("RANTAC", "Ranitidine", "A02BA02"),
    ("ACILOC", "Ranitidine", "A02BA02"),
    ("ONDEM", "Ondansetron", "A04AA01"),
    ("EMESET", "Ondansetron", "A04AA01"),
    ("ONDANSETRON", "Ondansetron", "A04AA01"),
    ("PERINORM", "Metoclopramide", "A03FA01"),
    ("CREON", "Pancreatin", "A09AA02"),
    ("PANCREATIN", "Pancreatin", "A09AA02"),
    ("DUPHALAC", "Lactulose", "A06AD11"),
    ("UDILIV", "Ursodeoxycholic acid", "A05AA02"),
    ("SUCRAL", "Sucralfate", "A02BX02"),
    ("ELECTRAL", "Oral rehydration salts", "A07CA"),
    ("ORS", "Oral rehydration salts", "A07CA"),
    # Cardiovascular & anticoagulants
    ("TELMA", "Telmisartan", "C09CA07"),
    ("TELMIKIND", "Telmisartan", "C09CA07"),
    ("TELMISARTAN", "Telmisartan", "C09CA07"),
    ("AMLONG", "Amlodipine", "C08CA01"),
    ("AMLOKIND", "Amlodipine", "C08CA01"),
    ("AMLODIPINE", "Amlodipine", "C08CA01"),
    ("METXL", "Metoprolol", "C07AB02"),
    ("METOLAR", "Metoprolol", "C07AB02"),
    ("ECOSPRIN", "Aspirin", "B01AC06"),
    ("ASPIRIN", "Aspirin", "B01AC06"),
    ("CLOPITAB", "Clopidogrel", "B01AC04"),
    ("CLOPIDOGREL", "Clopidogrel", "B01AC04"),
    ("ATORVA", "Atorvastatin", "C10AA05"),
    ("STORVAS", "Atorvastatin", "C10AA05"),
    ("ATORVASTATIN", "Atorvastatin", "C10AA05"),
    ("ROSUVAS", "Rosuvastatin", "C10AA07"),
    ("ROZAVEL", "Rosuvastatin", "C10AA07"),
    ("DYTOR", "Torasemide", "C03CA04"),
    ("LASIX", "Furosemide", "C03CA01"),
    ("ALDACTONE", "Spironolactone", "C03DA01"),
    ("SORBITRATE", "Isosorbide dinitrate", "C01DA08"),
    ("CORDARONE", "Amiodarone", "C01BD01"),
    ("CLEXANE", "Enoxaparin", "B01AB05"),
    ("ENOXAPARIN", "Enoxaparin", "B01AB05"),
    ("TRANEXA", "Tranexamic acid", "B02AA02"),
    ("PAUSE", "Tranexamic acid", "B02AA02"),
    # Steroids, thyroid, neuro & supplements
    ("WYSOLONE", "Prednisolone", "H02AB06"),
    ("DEXONA", "Dexamethasone", "H02AB02"),
    ("HYDROCORT", "Hydrocortisone", "H02AB09"),
    ("THYRONORM", "Levothyroxine", "H03AA01"),
    ("ELTROXIN", "Levothyroxine", "H03AA01"),
    ("LEVIPIL", "Levetiracetam", "N03AX14"),
    ("EPTOIN", "Phenytoin", "N03AB02"),
    ("VERTIN", "Betahistine", "N07CA01"),
    ("STUGERON", "Cinnarizine", "N07CA02"),
    ("SHELCAL", "Calcium + Vitamin D3", "A12AX"),
    ("CALCIROL", "Cholecalciferol (Vitamin D3)", "A11CC05"),
    ("LIMCEE", "Ascorbic acid (Vitamin C)", "A11GA01"),
    ("FOLVITE", "Folic acid", "B03BB01"),
    ("OROFER", "Iron + Folic acid", "B03AD03"),
    ("NEUROBION", "Vitamin B-complex", "A11DB"),
)

_FORM_PREFIX_RE = re.compile(
    r"^(?:TAB(?:LET)?S?|CAP(?:SULE)?S?|INJ(?:ECTION)?|SYP|SYRUP|SUSP(?:ENSION)?|"
    r"DROP(?:S)?|OINT(?:MENT)?|CREAM|GEL|LOTION|POWDER|SACHET|RESPULES?|"
    r"INHALER|SPRAY|SOL(?:UTION)?|IV|IM)\.?\s+",
    re.IGNORECASE,
)
_STRENGTH_RE = re.compile(
    r"\b(\d+(?:\.\d+)?(?:\s*/\s*\d+(?:\.\d+)?)?\s*(?:MG|MCG|GM|G|ML|IU|UNITS?|%|MEQ)(?:/\d*(?:\.\d+)?\s*(?:ML|MG|G))?)\b",
    re.IGNORECASE,
)
_TRAILING_QTY_RE = re.compile(r"\b\d+(?:\.\d+)?(?:\s*(?:MG|MCG|GM|G|ML|IU|UNITS?|%))?\b.*$", re.IGNORECASE)


def extract_strength(name: str) -> str | None:
    match = _STRENGTH_RE.search(name or "")
    if not match:
        return None
    return re.sub(r"\s+", " ", match.group(1).strip())


def extract_brand_stem(name: str) -> str | None:
    """Return normalized uppercase base brand stem (e.g. 'TAB ALLEGRA 120MG' -> 'ALLEGRA')."""
    cleaned = _FORM_PREFIX_RE.sub("", (name or "").strip().upper())
    cleaned = _TRAILING_QTY_RE.sub("", cleaned).strip(" -/.,")
    if len(cleaned) < 3:
        return None
    return cleaned


def infer_medicine_metadata(name: str) -> tuple[str | None, str | None, str | None]:
    """Return `(generic_name, strength, ingredient_code)` inferred from a medicine name."""
    raw = (name or "").strip()
    if not raw:
        return None, None, None
    upper = raw.upper()
    stripped = _FORM_PREFIX_RE.sub("", upper).strip()
    strength = extract_strength(raw)
    for token, generic, atc in INDIAN_BRAND_FORMULARY:
        if (
            stripped.startswith(token)
            or re.search(rf"(?<![A-Z0-9]){re.escape(token)}(?![A-Z0-9])", stripped)
        ):
            return generic, strength, atc
    return None, strength, None
