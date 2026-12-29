"""consent for an operation, for anaesthesia and for a blood transfusion

The catalogue held one purpose, clinical review, so a surgeon had nowhere to
record that the patient agreed to an operation (QA, 29 Dec 2026).

Revision ID: 0129
Revises: 0128
Create Date: 2026-12-30
"""

from __future__ import annotations

from alembic import op

revision = "0129"
down_revision = "0128"
branch_labels = None
depends_on = None

_PURPOSES = (
    ("6f0a4c1e-9f5e-4f0f-8a53-0c6b7e2d1a01", "surgery", "Surgery or another procedure"),
    ("6f0a4c1e-9f5e-4f0f-8a53-0c6b7e2d1a02", "anaesthesia", "Anaesthesia"),
    ("6f0a4c1e-9f5e-4f0f-8a53-0c6b7e2d1a03", "blood_transfusion", "Blood transfusion"),
)


def upgrade() -> None:
    for purpose_id, code, description in _PURPOSES:
        op.execute(
            f"""
            INSERT INTO consent_purposes
                (id, purpose_code, description, default_expiry_days, requires_explicit_consent, is_active)
            VALUES ('{purpose_id}'::uuid, '{code}', '{description}', NULL, true, true)
            ON CONFLICT (purpose_code) DO NOTHING
            """
        )


def downgrade() -> None:
    # A purpose that a recorded consent uses stays: the consent is evidence.
    for purpose_id, _code, _description in _PURPOSES:
        op.execute(
            f"""
            DELETE FROM consent_purposes p
            WHERE p.id = '{purpose_id}'::uuid
              AND NOT EXISTS (SELECT 1 FROM consent_records r WHERE r.purpose_id = p.id)
            """
        )
