"""Canonical Indian States/UTs (ISO 3166-2:IN) and LGD districts for Superadmin.

All 36 Indian states and union territories are bundled alongside official ABDM
HFR LGD districts so platform onboarding and control-room area grants always
work offline and never cross into clinical or /abdm/* routes (#464).
"""

from __future__ import annotations

import json
import logging
from functools import lru_cache
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.config import get_settings
from app.users.models import Facility

log = logging.getLogger(__name__)

_DATA_PATH = Path(__file__).with_name("india_locations.json")


@lru_cache(maxsize=1)
def _bundled_states() -> tuple[dict, ...]:
    raw = json.loads(_DATA_PATH.read_text(encoding="utf-8"))
    return tuple(raw["states"])


def _runtime_lgd_districts_by_lgd_code() -> dict[str, list[str]]:
    """Optionally merge newer districts when ABDM_LGD_REFERENCE_PATH is mounted."""
    path_str = (get_settings().abdm_lgd_reference_path or "").strip()
    if not path_str:
        return {}
    path = Path(path_str)
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        states = raw.get("states", {})
        if not isinstance(states, dict):
            return {}
        out: dict[str, list[str]] = {}
        for lgd_code, info in states.items():
            if not isinstance(info, dict):
                continue
            districts = info.get("districts", {})
            if isinstance(districts, dict):
                out[str(lgd_code)] = [str(v).strip() for v in districts.values() if isinstance(v, str) and v.strip()]
        return out
    except Exception:
        log.warning("Unable to read optional LGD reference file for platform locations", exc_info=True)
        return {}


VALID_STATE_CODES: frozenset[str] = frozenset(s["code"] for s in _bundled_states())
STATE_NAMES: dict[str, str] = {s["code"]: s["name"] for s in _bundled_states()}


def normalize_state_code(value: str) -> str:
    """Trim, uppercase, and enforce the 36-code ISO 3166-2:IN allowlist."""
    cleaned = (value or "").strip().upper()
    if cleaned not in VALID_STATE_CODES:
        raise ValueError("Select a valid Indian state or union territory code (ISO 3166-2:IN).")
    return cleaned


def _merge_districts(*sources: list[str]) -> list[str]:
    """Deduplicate case-insensitively (preferring earlier canonical spelling) and sort."""
    by_key: dict[str, str] = {}
    for names in sources:
        for raw in names:
            cleaned = (raw or "").strip()
            if not cleaned:
                continue
            key = cleaned.casefold()
            if key not in by_key:
                by_key[key] = cleaned
    return sorted(by_key.values(), key=str.casefold)


async def list_platform_locations(db: AsyncSession) -> dict:
    """Return all 36 Indian states/UTs with active flags and merged district lists."""
    rows = (
        await db.execute(select(Facility.state_code, Facility.district).distinct())
    ).all()

    active_states: set[str] = set()
    db_districts_by_state: dict[str, list[str]] = {}
    for raw_state, raw_district in rows:
        st = (raw_state or "").strip().upper()
        if not st:
            continue
        if st in VALID_STATE_CODES:
            active_states.add(st)
        if raw_district and raw_district.strip():
            db_districts_by_state.setdefault(st, []).append(raw_district.strip())

    runtime_lgd = _runtime_lgd_districts_by_lgd_code()
    states_out = []
    for entry in _bundled_states():
        code = entry["code"]
        lgd_code = entry.get("lgd_code", "")
        districts = _merge_districts(
            entry["districts"],
            runtime_lgd.get(lgd_code, []),
            db_districts_by_state.get(code, []),
        )
        states_out.append(
            {
                "code": code,
                "name": entry["name"],
                "active": code in active_states,
                "districts": districts,
            }
        )

    return {
        "active_states": sorted(active_states),
        "states": states_out,
    }
