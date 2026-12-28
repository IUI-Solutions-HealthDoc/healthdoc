"""Fill in the department of older visits that were saved without one.

Reception used to open a visit without a department and only then pick the
doctor's queue, so the visit kept no department: the control room showed "—"
and counted it under "Unassigned". New visits take it from the queue. This
fills the older ones from what was recorded, most certain first:

1. the queue the patient joined first (the rule new visits follow);
2. the ward an inpatient was admitted to;
3. the department the first doctor seen was rostered in that day, when it was
   exactly one, or else the doctor's own department.

A visit with none of these stays empty rather than being given a guess.

Revision ID: 0123
Revises: 0122
Create Date: 2026-12-28
"""

from __future__ import annotations

from alembic import op

revision = "0123"
down_revision = "0122"
branch_labels = None
depends_on = None

FROM_QUEUE = """
UPDATE visits v SET department_id = s.department_id
FROM (
    SELECT DISTINCT ON (t.visit_id) t.visit_id, q.department_id
    FROM queue_tokens t JOIN queues q ON q.id = t.queue_id
    ORDER BY t.visit_id, t.created_at, t.id
) s
JOIN departments d ON d.id = s.department_id
WHERE v.id = s.visit_id AND v.department_id IS NULL AND d.facility_id = v.facility_id
"""

FROM_WARD = """
UPDATE visits v SET department_id = s.department_id
FROM (
    SELECT DISTINCT ON (a.visit_id) a.visit_id, w.department_id
    FROM admissions a JOIN wards w ON w.id = a.ward_id
    WHERE w.department_id IS NOT NULL
    ORDER BY a.visit_id, a.admitted_at, a.id
) s
JOIN departments d ON d.id = s.department_id
WHERE v.id = s.visit_id AND v.department_id IS NULL AND v.visit_type = 'ipd' AND d.facility_id = v.facility_id
"""

FROM_DOCTOR = """
UPDATE visits v SET department_id = s.department_id
FROM (
    SELECT e.visit_id, COALESCE(r.department_id, u.department_id) AS department_id
    FROM (
        SELECT DISTINCT ON (visit_id) visit_id, provider_user_id, started_at, facility_id
        FROM encounters WHERE started_at IS NOT NULL
        ORDER BY visit_id, started_at, id
    ) e
    JOIN users u ON u.id = e.provider_user_id
    JOIN facilities f ON f.id = e.facility_id
    LEFT JOIN LATERAL (
        SELECT min(ro.department_id::text)::uuid AS department_id
        FROM rosters ro
        WHERE ro.staff_user_id = e.provider_user_id
          AND ro.roster_date = (e.started_at AT TIME ZONE f.timezone)::date
        HAVING count(DISTINCT ro.department_id) = 1
    ) r ON true
) s
JOIN departments d ON d.id = s.department_id
WHERE v.id = s.visit_id AND v.department_id IS NULL AND d.facility_id = v.facility_id
"""


def upgrade() -> None:
    for statement in (FROM_QUEUE, FROM_WARD, FROM_DOCTOR):
        op.execute(statement)


def downgrade() -> None:
    """No-op, as in 0110: the older release reads a filled department just as well,
    and nothing recorded which visits had none."""
    op.execute("SELECT 1")
