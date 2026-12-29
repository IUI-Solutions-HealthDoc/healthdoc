"""One reading of `lab_results.result_data` for every place that prints it.

A result is stored in one of two shapes:

- evaluated against the analyte catalogue: `_analytes` holds value, unit, flag
  and reference limits per analyte;
- typed row by row at the bench: parameter name -> plain value, or
  -> {"value", "unit", "reference_range"}.

Nothing is filled in here. A missing unit or range stays missing: the patient
portal used to print "Normal" for every value it couldn't find. A typed value is
marked high or low only against the range the laboratory typed beside it.
"""
from __future__ import annotations

import re
from decimal import Decimal
from typing import Any


def _number(value: int | float) -> str:
    """96.0 -> "96", 1250000.0 -> "1250000": every digit, no exponent."""
    return format(Decimal(str(value)).normalize(), "f")


def _range(low: Any, high: Any) -> str | None:
    if low is None and high is None:
        return None
    if low is None:
        return f"≤ {_text(high)}"
    if high is None:
        return f"≥ {_text(low)}"
    return f"{_text(low)} – {_text(high)}"


def _text(value: Any) -> str | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if isinstance(value, (int, float)):
        return _number(value)
    return str(value)


_NUMBER = r"(\d+(?:\.\d+)?)"
_BETWEEN = re.compile(rf"^{_NUMBER}\s*(?:-|–|to)\s*{_NUMBER}$", re.IGNORECASE)
_ONE_SIDED = re.compile(rf"^(<=|>=|<|>|≤|≥)\s*{_NUMBER}$")


def typed_flag(value: str | None, reference_range: str | None) -> str | None:
    """High or low for a plain number beside a plain range such as "12 - 16" or
    "< 200". Anything else ("negative", "1:80", two ranges) is left unmarked."""
    if not value or not reference_range or not re.fullmatch(_NUMBER, value):
        return None
    number, text = Decimal(value), reference_range.strip()
    if between := _BETWEEN.match(text):
        low, high = Decimal(between[1]), Decimal(between[2])
        if low > high:
            return None
        return "abnormal_low" if number < low else "abnormal_high" if number > high else None
    if one := _ONE_SIDED.match(text):
        limit = Decimal(one[2])
        outside = {
            "<": number >= limit, "<=": number > limit, "≤": number > limit,
            ">": number <= limit, ">=": number < limit, "≥": number < limit,
        }[one[1]]
        if outside:
            return "abnormal_high" if one[1] in ("<", "<=", "≤") else "abnormal_low"
    return None


def result_rows(result_data: dict[str, Any] | None) -> list[dict[str, str | None]]:
    """[{name, value, unit, reference_range, flag}] in the order they were stored."""
    data = result_data or {}
    analytes = data.get("_analytes")
    rows: list[dict[str, str | None]] = []
    if isinstance(analytes, dict) and analytes:
        for code, info in analytes.items():
            if not isinstance(info, dict):
                continue
            flag = str(info.get("flag") or "normal")
            rows.append({
                "name": str(info.get("analyte_name") or code),
                "value": _text(info.get("value")),
                "unit": _text(info.get("unit")),
                "reference_range": _range(info.get("reference_low"), info.get("reference_high")),
                "flag": None if flag == "normal" else flag,
            })
        return rows
    for name, raw in data.items():
        if str(name).startswith("_"):
            continue
        entry = raw if isinstance(raw, dict) else {"value": raw}
        if "value" not in entry:
            entry = {"value": "; ".join(f"{key}: {value}" for key, value in entry.items())}
        value, reference_range = _text(entry.get("value")), _text(entry.get("reference_range"))
        rows.append({
            "name": str(name),
            "value": value,
            "unit": _text(entry.get("unit")),
            "reference_range": reference_range,
            "flag": typed_flag(value, reference_range),
        })
    return rows
