"""The code of a lab test that was ordered by name.

A doctor may type a test instead of picking it from the hospital's list. The
order then had no code, the analyte catalogue wasn't found, so the bench had to
type the result as raw data, and no tariff could ever match, which blocked the
patient's whole bill (FT walkthrough, Dec 2026).
"""
from __future__ import annotations

import re
import uuid

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

#: lab_order_items.test_code and charge_master.charge_code are both 30 long.
CODE_MAX = 30

#: Other names of the panels in the analyte catalogue. Same test, so it has the
#: same analytes and the same price; nothing is matched by likeness.
_KNOWN = {
    "CBC": ("cbc", "complete blood count", "complete blood picture", "cbp", "hemogram", "haemogram"),
    "ELECTROLYTES": ("electrolytes", "serum electrolytes", "s electrolytes", "electrolyte panel"),
    "RFT": ("rft", "kft", "renal function test", "renal function tests", "kidney function test",
            "kidney function tests", "renal panel", "kidney panel"),
    "HEMOGLOBIN": ("hemoglobin", "haemoglobin", "hb"),
}
_BY_NAME = {name: code for code, names in _KNOWN.items() for name in names}


def derive_test_code(name: str | None) -> str | None:
    """A stable code for a typed test name: "Fasting blood sugar" -> FASTING_BLOOD_SUGAR."""
    words = re.sub(r"[^a-z0-9]+", " ", (name or "").lower()).strip()
    if not words:
        # A name in another script has no letters to build a code from. One
        # shared code lets the hospital set one price for such tests.
        return "LAB_OTHER" if (name or "").strip() else None
    return _BY_NAME.get(words) or words.upper().replace(" ", "_")[:CODE_MAX].strip("_")


async def resolve_test_code(
    db: AsyncSession, facility_id: uuid.UUID, *, test_code: str | None, test_name: str
) -> str | None:
    """The ordered code, else the hospital's own code for this name, else a derived one."""
    if test_code and test_code.strip():
        return test_code.strip()
    from app.diagnostics.models import DiagnosticTest

    listed = (
        await db.execute(
            select(DiagnosticTest.code)
            .where(
                DiagnosticTest.facility_id == facility_id,
                DiagnosticTest.category == "pathology",
                DiagnosticTest.is_active.is_(True),
                func.lower(DiagnosticTest.name) == test_name.strip().lower(),
            )
            .order_by(DiagnosticTest.code)
            .limit(1)
        )
    ).scalar_one_or_none()
    return listed or derive_test_code(test_name)
