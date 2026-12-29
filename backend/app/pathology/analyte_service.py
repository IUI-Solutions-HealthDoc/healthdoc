"""Structured analyte validation and reference range evaluation service (HD-19, §3 0076).

Evaluates test result payloads against database-backed analyte reference intervals,
automatically flags abnormal and critical values, and drives laboratory alerting.
"""
from __future__ import annotations

import math
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.pathology.models import LabAnalyte


async def get_analytes_for_test(
    db: AsyncSession,
    test_code: str,
    *,
    patient_sex: str | None = None,
    patient_age_days: int | None = None,
) -> list[LabAnalyte]:
    """Retrieves analyte definitions and reference ranges for a test code.

    When multiple demographic brackets exist for the same analyte_code, selects
    the most specific row matching `(patient_sex, patient_age_days)` and highest
    `version`, ordered by `(display_order, analyte_code)`.
    """
    stmt = (
        select(LabAnalyte)
        .where(LabAnalyte.test_code.ilike(test_code))
        .order_by(
            LabAnalyte.display_order.asc(),
            LabAnalyte.analyte_code.asc(),
            LabAnalyte.version.desc(),
        )
    )
    result = await db.execute(stmt)
    all_analytes = list(result.scalars().all())

    norm_sex = patient_sex.lower().strip() if patient_sex else None

    def _matches(a: LabAnalyte) -> tuple[bool, int]:
        specificity = 0
        a_sex = (a.sex or "").lower().strip() if getattr(a, "sex", None) else ""
        if a_sex and a_sex != "all":
            if norm_sex is None or a_sex != norm_sex:
                return False, -1
            specificity += 2
        min_d = getattr(a, "age_min_days", None)
        max_d = getattr(a, "age_max_days", None)
        if min_d is not None or max_d is not None:
            if patient_age_days is None:
                return False, -1
            if min_d is not None and patient_age_days < min_d:
                return False, -1
            if max_d is not None and patient_age_days > max_d:
                return False, -1
            specificity += 1
        return True, specificity

    grouped: dict[str, list[LabAnalyte]] = {}
    order_keys: list[str] = []
    for a in all_analytes:
        k = a.analyte_code.lower()
        if k not in grouped:
            grouped[k] = []
            order_keys.append(k)
        grouped[k].append(a)

    selected: list[LabAnalyte] = []
    for k in order_keys:
        candidates = grouped[k]
        best: LabAnalyte | None = None
        best_score = (-1, -1)
        for cand in candidates:
            ok, spec = _matches(cand)
            if ok and (spec, cand.version) > best_score:
                best = cand
                best_score = (spec, cand.version)
        if best is None:
            best = candidates[0]
        selected.append(best)

    selected.sort(key=lambda a: (getattr(a, "display_order", 0) or 0, a.analyte_code.lower()))
    return selected


def _never_negative(analyte: LabAnalyte) -> bool:
    """A count or a concentration, going by its own limits.

    Base excess and the like have limits below zero and stay allowed.
    """
    limits = [
        limit
        for limit in (analyte.reference_low, analyte.reference_high, analyte.critical_low, analyte.critical_high)
        if limit is not None
    ]
    return bool(limits) and min(limits) >= 0


async def evaluate_result_analytes(
    db: AsyncSession,
    test_code: str | None,
    result_data: dict[str, Any],
    *,
    patient_sex: str | None = None,
    patient_age_days: int | None = None,
    prior_analytes: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Validates result values against analyte rules and computes clinical flags.

    Returns:
        (augmented_result_data, critical_flagged_analyte_names)
    """
    critical_fields: list[str] = []
    clean_data = {k: v for k, v in result_data.items() if not k.startswith("_")}

    if test_code:
        analytes = await get_analytes_for_test(
            db,
            test_code,
            patient_sex=patient_sex,
            patient_age_days=patient_age_days,
        )
        if analytes:
            evaluations: dict[str, dict[str, Any]] = {}
            delta_warnings: list[dict[str, Any]] = []
            for analyte in analytes:
                # Support exact code, lowercase code, or analyte name / unit-qualified key (e.g. hemoglobin_g_dl)
                code = analyte.analyte_code
                val = clean_data.get(code)
                if val is None and code.lower() in clean_data:
                    val = clean_data.get(code.lower())
                if val is None:
                    a_name = analyte.analyte_name.lower().replace("-", "_").replace(" ", "_")
                    for k, v in clean_data.items():
                        k_norm = k.lower().replace("-", "_").replace(" ", "_")
                        if k_norm == a_name or k_norm.startswith(f"{a_name}_") or a_name.startswith(f"{k_norm}_"):
                            val = v
                            break

                if val is None:
                    if analyte.is_required:
                        raise ValueError(
                            f"Missing required analyte: {analyte.analyte_name} ({analyte.analyte_code})"
                        )
                    continue

                if analyte.value_type == "numeric":
                    if isinstance(val, bool):
                        raise ValueError(
                            f"Analyte '{analyte.analyte_name}' must be numeric, got boolean: {val!r}"
                        )
                    try:
                        num_val = float(val)
                    except (ValueError, TypeError):
                        raise ValueError(
                            f"Analyte '{analyte.analyte_name}' must contain a numeric value, got: {val!r}"
                        )
                    if math.isnan(num_val) or math.isinf(num_val):
                        raise ValueError(
                            f"Analyte '{analyte.analyte_name}' must contain a finite numeric value, got: {val!r}"
                        )

                    if num_val < 0 and _never_negative(analyte):
                        raise ValueError(f"Analyte '{analyte.analyte_name}' cannot be below zero")

                    flag = "normal"
                    if analyte.critical_low is not None and num_val < float(analyte.critical_low):
                        flag = "critical_low"
                        critical_fields.append(code)
                    elif analyte.critical_high is not None and num_val > float(analyte.critical_high):
                        flag = "critical_high"
                        critical_fields.append(code)
                    elif analyte.reference_low is not None and num_val < float(analyte.reference_low):
                        flag = "abnormal_low"
                    elif analyte.reference_high is not None and num_val > float(analyte.reference_high):
                        flag = "abnormal_high"

                    entry: dict[str, Any] = {
                        "value": num_val,
                        "unit": analyte.unit,
                        "flag": flag,
                        "analyte_name": analyte.analyte_name,
                        "version": analyte.version,
                        "reference_low": float(analyte.reference_low) if analyte.reference_low is not None else None,
                        "reference_high": float(analyte.reference_high) if analyte.reference_high is not None else None,
                        "critical_low": float(analyte.critical_low) if analyte.critical_low is not None else None,
                        "critical_high": float(analyte.critical_high) if analyte.critical_high is not None else None,
                    }

                    # Delta check against patient's prior current value for same analyte
                    prior_info = (prior_analytes or {}).get(code)
                    if isinstance(prior_info, dict) and isinstance(prior_info.get("value"), (int, float)):
                        prev_val = float(prior_info["value"])
                        if prev_val != 0:
                            delta_pct = round(((num_val - prev_val) / abs(prev_val)) * 100.0, 1)
                            entry["prior_value"] = prev_val
                            entry["delta_pct"] = delta_pct
                            if abs(delta_pct) >= 50.0:
                                entry["delta_warning"] = True
                                delta_warnings.append({
                                    "analyte_code": code,
                                    "analyte_name": analyte.analyte_name,
                                    "prior_value": prev_val,
                                    "current_value": num_val,
                                    "delta_pct": delta_pct,
                                })

                    evaluations[code] = entry
                else:
                    evaluations[code] = {
                        "value": str(val),
                        "unit": analyte.unit,
                        "flag": "normal",
                        "analyte_name": analyte.analyte_name,
                        "version": analyte.version,
                    }

            clean_data["_analytes"] = evaluations
            if critical_fields:
                clean_data["_has_critical"] = True
            if delta_warnings:
                clean_data["_delta_warnings"] = delta_warnings
            return clean_data, critical_fields

    # No approved analyte catalogue for this test. Do not apply a placeholder
    # haemoglobin range: an unapproved limit must not create a critical alert.
    return clean_data, critical_fields
