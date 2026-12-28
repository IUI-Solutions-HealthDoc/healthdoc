"""Take back the 5 h 30 min that ward vitals were saved late by.

The Add vitals form sent the nurse's clock time without its time zone, and the
API read it as UTC. A reading taken at 11:30 in India was stored as 11:30 UTC
and shown as 17:00, later than the moment it was typed in.

A reading cannot be taken after it was recorded, so a row whose `measured_at`
is later than its own `created_at` can only be one of these, and moving it back
by India's offset gives the time that was typed. Five minutes are allowed for a
nurse's clock that runs fast. Readings entered more than 5 h 30 min after they
were taken carry the same error but look like ordinary late entries, so they
are left alone rather than guessed at.

Every correction leaves an audit entry with the old and the new time. The
downgrade puts back exactly the rows those entries name.

Revision ID: 0118
Revises: 0117
Create Date: 2026-12-28
"""

from __future__ import annotations

from alembic import op

revision = "0118"
down_revision = "0117"
branch_labels = None
depends_on = None

REASON = "Time corrected by migration 0118: the form had saved India time as UTC, 5 h 30 min late."


def upgrade() -> None:
    op.execute(
        f"""
        WITH late AS (
            SELECT v.id, v.patient_id, v.measured_at AS old_time,
                   v.measured_at - interval '5 hours 30 minutes' AS new_time,
                   visit.facility_id, visit.id AS visit_id
              FROM vitals v
              LEFT JOIN admissions a ON a.id = v.admission_id
              LEFT JOIN encounters e ON e.id = v.encounter_id
              JOIN visits visit ON visit.id = COALESCE(a.visit_id, e.visit_id)
             WHERE v.measured_at > v.created_at + interval '5 minutes'
               AND v.measured_at - interval '5 hours 30 minutes' <= v.created_at + interval '5 minutes'
        ), fixed AS (
            UPDATE vitals v SET measured_at = late.new_time
              FROM late WHERE v.id = late.id
            RETURNING v.id
        )
        INSERT INTO audit_logs
            (facility_id, action, resource_type, resource_id, patient_id, visit_id, old_value, new_value, reason)
        SELECT late.facility_id, 'update', 'vitals', late.id, late.patient_id, late.visit_id,
               jsonb_build_object('measured_at', late.old_time),
               jsonb_build_object('measured_at', late.new_time),
               '{REASON}'
          FROM late JOIN fixed ON fixed.id = late.id
         ORDER BY late.old_time, late.id;
        """
    )


def downgrade() -> None:
    op.execute(
        f"""
        UPDATE vitals v SET measured_at = (l.old_value ->> 'measured_at')::timestamptz
          FROM audit_logs l
         WHERE l.resource_type = 'vitals' AND l.resource_id = v.id AND l.reason = '{REASON}'
           AND v.measured_at = (l.new_value ->> 'measured_at')::timestamptz;
        """
    )
