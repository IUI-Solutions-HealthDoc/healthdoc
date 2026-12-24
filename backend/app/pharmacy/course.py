"""How many tablets or capsules a prescription line adds up to.

Prescriptions store dose, frequency and duration but no total, so the counter
had nothing to compare a quantity with: 100 tablets went out against a
10-tablet course. Only whole-unit medicines are worked out here. A syrup, an
as-needed line or a dose that cannot be read returns None, because a guessed
limit would refuse a correct supply.
"""

from __future__ import annotations

import re
from decimal import ROUND_CEILING, Decimal

_COUNTED_FORMS = frozenset({"tablet", "capsule"})
_DOSES_PER_DAY = {
    "OD": 1, "QD": 1, "HS": 1, "BD": 2, "BID": 2, "TDS": 3, "TID": 3, "QID": 4, "QDS": 4,
    "Q24H": 1, "Q12H": 2, "Q8H": 3, "Q6H": 4, "Q4H": 6,
}
_SINGLE_DOSE = frozenset({"STAT", "ONCE", "SINGLE", "SINGLE DOSE"})
_NUMBER = r"\d+(?:\.\d+)?"
_SCHEDULE = re.compile(
    rf"(?<![\d.-])({_NUMBER})\s*-\s*({_NUMBER})\s*-\s*({_NUMBER})(?:\s*-\s*({_NUMBER}))?(?![\d.-])"
)
_COUNT = re.compile(rf"^\s*({_NUMBER})\s*(?:tabs?|tablets?|caps?|capsules?)\b", re.IGNORECASE)
_MASS = re.compile(rf"^\s*({_NUMBER})\s*(mcg|mg|g|gm)\s*$", re.IGNORECASE)
_IN_MCG = {"mcg": Decimal(1), "mg": Decimal(1000), "g": Decimal(1_000_000), "gm": Decimal(1_000_000)}


def _mass(value: str | None) -> Decimal | None:
    match = _MASS.match(value or "")
    return Decimal(match[1]) * _IN_MCG[match[2].lower()] if match else None


def _units_per_dose(dosage: str | None, strength: str | None) -> Decimal | None:
    count = _COUNT.match(dosage or "")
    if count:
        return Decimal(count[1])
    dose, unit = _mass(dosage), _mass(strength)
    return dose / unit if dose and unit else None


def course_quantity(
    *,
    form: str | None,
    strength: str | None,
    dosage: str | None,
    frequency: str | None,
    duration_days: int | None,
) -> Decimal | None:
    """Whole units for the full course, or None when it cannot be worked out."""
    if form not in _COUNTED_FORMS:
        return None
    schedule = _SCHEDULE.search(frequency or "") or _SCHEDULE.search(dosage or "")
    if schedule:
        per_day = sum((Decimal(slot) for slot in schedule.groups() if slot), Decimal(0))
        total = per_day * duration_days if duration_days else None
    else:
        units = _units_per_dose(dosage, strength)
        code = (frequency or "").strip().upper()
        if units is None:
            total = None
        elif code in _SINGLE_DOSE:
            total = units
        elif code in _DOSES_PER_DAY and duration_days:
            total = units * _DOSES_PER_DAY[code] * duration_days
        else:
            total = None
    return total.to_integral_value(ROUND_CEILING) if total else None
