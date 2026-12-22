"""Shared SQL search utilities."""
from __future__ import annotations


def escape_like(term: str) -> str:
    """Escape SQL LIKE/ILIKE wildcards (\\, %, _) for use with escape='\\'."""
    return term.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
