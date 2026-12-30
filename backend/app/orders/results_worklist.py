"""GET /orders/results-worklist — the doctor's outstanding results.

The screen that asks "what have I ordered, what has come back, and what still
needs my sign-off". It had no backend: the frontend fixture's own docstring
said it was "backed by GET /pathology/order-items and GET /radiology/order-items,
joined with each item's current result" — a join across two modules that no
endpoint performed and that the browser cannot do without fetching every order
item in the facility.

Why one endpoint rather than two calls plus a client-side merge:

  * The lab and radiology halves must be ranked against each other. A STAT lab
    and a routine scan sort into one list; two independently-paged calls cannot
    produce that ordering without over-fetching both.
  * The review status comes from doctor_reviews, which is keyed by
    lab_order_item_id OR radiology_order_item_id. Resolving it per row in the
    browser is N+1 over a clinician's whole worklist.

Scoping follows queue.service.get_doctor_worklist, the established precedent:
a doctor sees their own, an admin sees the facility. Both are facility-scoped
first — `orders.facility_id` is the boundary, and it is applied to both halves
of the union rather than to the result, so neither half can leak on its own.
"""
from __future__ import annotations

import uuid
from typing import Any, Literal

import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.models import AuditLog

# Ranking is server-side (see the ORDER BY below) and deliberately not re-sorted
# by the client. STAT before urgent before routine, then most-recently-reported
# first; items with no result yet sort last within their priority via NULLS
# LAST, because a clinician scanning this list is looking for what has come back.
_CTES = """
WITH lab AS (
    SELECT
        li.id                      AS id,
        'lab'                      AS order_type,
        o.id                       AS order_id,
        o.order_number             AS order_number,
        o.encounter_id             AS encounter_id,
        o.patient_id               AS patient_id,
        o.priority                 AS priority,
        li.accession_number        AS accession_number,
        li.test_name               AS test_name,
        NULL                       AS modality,
        li.status                  AS status,
        r.status                   AS result_status,
        r.created_at               AS reported_at,
        COALESCE((r.result_data->>'_has_critical')::boolean, FALSE) AS is_critical
    FROM lab_order_items li
    JOIN orders o ON o.id = li.order_id
    LEFT JOIN lab_results r
           ON r.lab_order_item_id = li.id AND r.is_current
    WHERE o.facility_id = :facility_id
      AND (:all_doctors OR o.created_by = :caller_id)
),
rad AS (
    SELECT
        ri.id                      AS id,
        'radiology'                AS order_type,
        o.id                       AS order_id,
        o.order_number             AS order_number,
        o.encounter_id             AS encounter_id,
        o.patient_id               AS patient_id,
        o.priority                 AS priority,
        ri.accession_number        AS accession_number,
        ri.scan_type               AS test_name,
        ri.modality                AS modality,
        ri.status                  AS status,
        rep.status                 AS result_status,
        rep.created_at             AS reported_at,
        COALESCE(rep.is_critical, FALSE) AS is_critical
    FROM radiology_order_items ri
    JOIN orders o ON o.id = ri.order_id
    LEFT JOIN radiology_reports rep
           ON rep.radiology_order_item_id = ri.id AND rep.is_current
    WHERE o.facility_id = :facility_id
      AND (:all_doctors OR o.created_by = :caller_id)
),
merged AS (
    SELECT * FROM lab
    UNION ALL
    SELECT * FROM rad
),
-- doctor_reviews is keyed by whichever item type the review is for. The latest
-- review only: a plain join listed an item once per review, so a re-reviewed
-- CBC appeared twice (QA 16 Oct 2026, duplicate React key). Scoped to the
-- caller's facility as well: a review row is itself facility-stamped (0038).
reviews AS (
    SELECT DISTINCT ON (COALESCE(d.lab_order_item_id, d.radiology_order_item_id))
        COALESCE(d.lab_order_item_id, d.radiology_order_item_id) AS item_id,
        d.status
    FROM doctor_reviews d
    WHERE d.facility_id = :facility_id
      AND COALESCE(d.lab_order_item_id, d.radiology_order_item_id) IS NOT NULL
    ORDER BY COALESCE(d.lab_order_item_id, d.radiology_order_item_id), d.created_at DESC
),
worklist AS (
    SELECT
        m.*,
        p.full_name AS patient_name,
        COALESCE(p.uhid, p.thid) AS uhid,
        dr.status AS review_status,
        (m.result_status IS NOT NULL AND dr.status IS DISTINCT FROM 'signed_off') AS is_unread,
        (m.result_status IS NOT NULL AND m.is_critical) AS is_critical_result
    FROM merged m
    JOIN patients p ON p.id = m.patient_id
    LEFT JOIN reviews dr ON dr.item_id = m.id
    WHERE CAST(:pattern AS text) IS NULL
       OR p.full_name ILIKE :pattern
       OR p.uhid ILIKE :pattern
       OR p.thid ILIKE :pattern
       OR m.test_name ILIKE :pattern
       OR m.accession_number ILIKE :pattern
       OR m.order_number ILIKE :pattern
)
"""

_PAGE_SQL = sa.text(_CTES + """
SELECT * FROM worklist
WHERE :view = 'all'
   OR (:view = 'unread' AND is_unread)
   OR (:view = 'critical' AND is_critical_result)
ORDER BY
    is_critical DESC,
    CASE priority WHEN 'stat' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END,
    reported_at DESC NULLS LAST,
    accession_number,
    id
LIMIT :limit OFFSET :offset
""")

# How many each tab holds for the same search, over every page.
_COUNT_SQL = sa.text(_CTES + """
SELECT count(*) AS total,
       count(*) FILTER (WHERE is_unread) AS unread,
       count(*) FILTER (WHERE is_critical_result) AS critical
FROM worklist
""")

ResultView = Literal["all", "unread", "critical"]


def _pattern(search: str | None) -> str | None:
    """The typed words anywhere in the text; % and _ mean themselves."""
    term = (search or "").strip()
    if not term:
        return None
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


async def get_results_worklist(
    db: AsyncSession,
    *,
    caller_id: uuid.UUID,
    facility_id: uuid.UUID,
    caller_roles: list[str],
    view: ResultView = "all",
    search: str | None = None,
    limit: int = 25,
    offset: int = 0,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """One page of a clinician's lab and radiology items, and the tab counts.

    The list used to stop at 200 rows with no way to the older ones, and had no
    search (bug sheets, 29 Dec 2026).

    `all_doctors` is derived from the caller's roles, never from a query
    parameter — a doctor who could pass `all=true` would be reading colleagues'
    worklists, and the whole point of the scope is that they cannot.
    """
    scope = {
        "facility_id": str(facility_id),
        "caller_id": str(caller_id),
        "all_doctors": "admin" in caller_roles,
        "pattern": _pattern(search),
    }
    rows = (await db.execute(
        _PAGE_SQL, {**scope, "view": view, "limit": limit, "offset": offset},
    )).mappings().all()
    counts = (await db.execute(_COUNT_SQL, scope)).mappings().one()
    reasons = await _cancel_reasons(db, facility_id, [
        row["id"] for row in rows if row["order_type"] == "radiology" and row["status"] == "cancelled"
    ])
    return [{**row, "cancel_reason": reasons.get(str(row["id"]))} for row in rows], dict(counts)


async def _cancel_reasons(
    db: AsyncSession, facility_id: uuid.UUID, scan_ids: list[Any],
) -> dict[str, str]:
    """Why radiology cancelled these scans.

    The reason is stored in the audit trail alone, so the doctor who had
    ordered the scan saw "cancelled" and had to ring the department.
    """
    if not scan_ids:
        return {}
    found = await db.execute(
        sa.select(AuditLog.resource_id, AuditLog.reason)
        .where(
            AuditLog.facility_id == facility_id,
            AuditLog.resource_type == "radiology_order_items",
            AuditLog.resource_id.in_(scan_ids),
            AuditLog.action == "cancel",
            AuditLog.reason.is_not(None),
        )
        .order_by(AuditLog.created_at)
    )
    return {str(scan_id): reason for scan_id, reason in found}
