"""Backfill expanded Indian hospital medicine formulary metadata.

Revision ID: 0112
Revises: 0111
Create Date: 2026-12-23

Backfills NULL `generic_name`, `strength`, and WHO ATC `ingredient_code` on
`inventory_items` (`item_type = 'medicine'`) using the expanded formulary in
`app.inventory.formulary` (covering additional Indian hospital brands such as
AKT 3/4, Amlopres, Concor, Cardivas, Flexon, Linid, Medrol, Mucaine, Norad,
Rifagut, Urimax, and INN generic names) without overwriting manually maintained
values.
"""
from __future__ import annotations

from alembic import op
from sqlalchemy import text

from app.inventory.formulary import infer_medicine_metadata

revision = "0112"
down_revision = "0111"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    rows = bind.execute(
        text(
            """
            SELECT id, name, generic_name, strength, ingredient_code
            FROM inventory_items
            WHERE item_type = 'medicine'
              AND (generic_name IS NULL OR strength IS NULL OR ingredient_code IS NULL)
            """
        )
    ).mappings().all()

    for row in rows:
        inferred_generic, inferred_strength, inferred_code = infer_medicine_metadata(row["name"])
        next_generic = row["generic_name"] or inferred_generic
        next_strength = row["strength"] or inferred_strength
        next_code = row["ingredient_code"] or inferred_code
        if (
            next_generic != row["generic_name"]
            or next_strength != row["strength"]
            or next_code != row["ingredient_code"]
        ):
            bind.execute(
                text(
                    """
                    UPDATE inventory_items
                    SET generic_name = :generic_name,
                        strength = :strength,
                        ingredient_code = :ingredient_code
                    WHERE id = :id
                    """
                ),
                {
                    "id": row["id"],
                    "generic_name": next_generic,
                    "strength": next_strength,
                    "ingredient_code": next_code,
                },
            )


def downgrade() -> None:
    """No-op: preserving backfilled formulary reference metadata."""
    op.execute("SELECT 1")
