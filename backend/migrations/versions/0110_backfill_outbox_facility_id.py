"""Backfill facility_id on legacy pre-0109 outbox rows.

Revision ID: 0110
Revises: 0109
Create Date: 2026-12-22

Migration 0109 added nullable `facility_id` columns to `outbox_events` and
`outbox_dead_letter`. Backfilling pre-0109 rows lets outbox queries enforce
strict `facility_id = :caller_facility_id` isolation without exposing NULL
rows across tenants.
"""

from alembic import op

revision = "0110"
down_revision = "0109"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        UPDATE outbox_events oe
           SET facility_id = t.facility_id
          FROM fhir_bundle_transactions t
         WHERE oe.facility_id IS NULL
           AND oe.aggregate_type = 'fhir_bundle'
           AND oe.aggregate_id = t.id
        """
    )
    op.execute(
        """
        UPDATE outbox_events oe
           SET facility_id = p.facility_id
          FROM patients p
         WHERE oe.facility_id IS NULL
           AND oe.aggregate_type = 'patient'
           AND oe.aggregate_id = p.id
        """
    )
    op.execute(
        """
        UPDATE outbox_dead_letter dl
           SET facility_id = oe.facility_id
          FROM outbox_events oe
         WHERE dl.facility_id IS NULL
           AND dl.original_event_id = oe.id
           AND oe.facility_id IS NOT NULL
        """
    )
    op.execute(
        """
        UPDATE outbox_dead_letter dl
           SET facility_id = t.facility_id
          FROM fhir_bundle_transactions t
         WHERE dl.facility_id IS NULL
           AND dl.aggregate_type = 'fhir_bundle'
           AND dl.aggregate_id = t.id
        """
    )
    op.execute(
        """
        UPDATE outbox_dead_letter dl
           SET facility_id = p.facility_id
          FROM patients p
         WHERE dl.facility_id IS NULL
           AND dl.aggregate_type = 'patient'
           AND dl.aggregate_id = p.id
        """
    )


def downgrade() -> None:
    """No-op: preserving backfilled facility_id ownership on downgrade is intentional."""
    op.execute("SELECT 1")
