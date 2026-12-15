"""One spelling per payer scheme.

The same scheme reached the tariff table as ``PMJAY``, ``PM-JAY`` and
``pmjay``. Tariff lookup compared the strings exactly, so an invoice carrying
one spelling silently missed the scheme rate entered under another and fell
back to the general (self-pay) price, with nothing on screen to say so
(QA, /billing/tariffs, 15 Dec 2026).

Codes are canonicalised on the way in (upper case, no spaces, hyphens or
underscores) and compared through the same rule in SQL, so rows written
before this change still match without a data migration.
"""
from __future__ import annotations

import re

import sqlalchemy as sa

_SEPARATORS = re.compile(r"[\s_\-]+")


def canonical_scheme_code(value: str | None) -> str | None:
    if value is None:
        return None
    code = _SEPARATORS.sub("", value).upper()
    return code or None


def scheme_key(column: sa.ColumnElement) -> sa.ColumnElement:
    """SQL twin of ``canonical_scheme_code`` for stored values."""
    stripped = column
    for separator in ("-", "_", " "):
        stripped = sa.func.replace(stripped, separator, "")
    return sa.func.upper(stripped)
