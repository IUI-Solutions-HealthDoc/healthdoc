"""Seed Indian UIP vaccine catalogue and backfill medicine formulary metadata.

Revision ID: 0111
Revises: 0110
Create Date: 2026-12-22

1. Seeds the nine canonical Indian Universal Immunization Programme (UIP)
   vaccines into `vaccine_catalogue` idempotently (`ON CONFLICT (code) DO NOTHING`).
   Previously only `seed_dev_data.py` called `ensure_catalogue_seeded()`, so
   staging and fresh environments had an empty Immunization catalogue.
2. Backfills NULL `generic_name`, `strength`, and WHO ATC `ingredient_code` on
   existing active `inventory_items` (`item_type = 'medicine'`) using the
   curated Indian brand formulary (`app.inventory.formulary`) without
   overwriting any manually maintained values.
"""
from __future__ import annotations

import uuid

from alembic import op
from sqlalchemy import text

from app.inventory.formulary import infer_medicine_metadata

revision = "0111"
down_revision = "0110"
branch_labels = None
depends_on = None

_VACCINE_NS = uuid.uuid5(uuid.NAMESPACE_URL, "healthdoc:uip-vaccines")

_DEFAULT_UIP_VACCINES: tuple[dict[str, object], ...] = (
    {
        "code": "BCG",
        "name": "Bacillus Calmette–Guérin (BCG)",
        "target_disease": "Tuberculosis",
        "standard_doses": 1,
        "min_age_days": 0,
        "max_age_days": 365,
        "route": "intradermal",
        "site": "left_upper_arm",
        "dose_quantity": "0.05 ml",
    },
    {
        "code": "OPV-0",
        "name": "Oral Polio Vaccine Birth Dose",
        "target_disease": "Poliomyelitis",
        "standard_doses": 1,
        "min_age_days": 0,
        "max_age_days": 15,
        "route": "oral",
        "site": "oral",
        "dose_quantity": "2 drops",
    },
    {
        "code": "HEPB-0",
        "name": "Hepatitis B Birth Dose",
        "target_disease": "Hepatitis B",
        "standard_doses": 1,
        "min_age_days": 0,
        "max_age_days": 1,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "PENTAVALENT-1",
        "name": "Pentavalent Dose 1 (DPT + HepB + Hib)",
        "target_disease": "Diphtheria, Pertussis, Tetanus, Hep B, Hib",
        "standard_doses": 1,
        "min_age_days": 42,
        "max_age_days": 365,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "ROTA-1",
        "name": "Rotavirus Vaccine Dose 1",
        "target_disease": "Rotavirus Diarrhoea",
        "standard_doses": 1,
        "min_age_days": 42,
        "max_age_days": 365,
        "route": "oral",
        "site": "oral",
        "dose_quantity": "5 drops",
    },
    {
        "code": "PCV-1",
        "name": "Pneumococcal Conjugate Vaccine Dose 1",
        "target_disease": "Pneumococcal Disease",
        "standard_doses": 1,
        "min_age_days": 42,
        "max_age_days": 365,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "MEASLES-1",
        "name": "Measles & Rubella (MR) Dose 1",
        "target_disease": "Measles, Rubella",
        "standard_doses": 1,
        "min_age_days": 270,
        "max_age_days": 1825,
        "route": "subcutaneous",
        "site": "right_upper_arm",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "DPT-BOOSTER-1",
        "name": "DPT Booster 1",
        "target_disease": "Diphtheria, Pertussis, Tetanus",
        "standard_doses": 1,
        "min_age_days": 480,
        "max_age_days": 2555,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "TD",
        "name": "Tetanus and Adult Diphtheria (Td)",
        "target_disease": "Tetanus, Diphtheria",
        "standard_doses": 1,
        "min_age_days": 3650,
        "max_age_days": None,
        "route": "intramuscular",
        "site": "upper_arm",
        "dose_quantity": "0.5 ml",
    },
)


def upgrade() -> None:
    bind = op.get_bind()

    for vaccine in _DEFAULT_UIP_VACCINES:
        bind.execute(
            text(
                """
                INSERT INTO vaccine_catalogue (
                    id, code, name, target_disease, standard_doses,
                    min_age_days, max_age_days, route, site, dose_quantity, is_active
                )
                VALUES (
                    :id, :code, :name, :target_disease, :standard_doses,
                    :min_age_days, :max_age_days, :route, :site, :dose_quantity, true
                )
                ON CONFLICT (code) DO NOTHING
                """
            ),
            {"id": str(uuid.uuid5(_VACCINE_NS, str(vaccine["code"]))), **vaccine},
        )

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
    """No-op: preserving reference vaccine catalogue and backfilled ingredient metadata."""
    op.execute("SELECT 1")
