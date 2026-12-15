"""One active appointment service per (facility, department, name).

Revision ID: 0108
Revises: 0107
Create Date: 2026-12-15

QA (15 Dec 2026) found three identical "OPD Consultation (15 min)" entries in
the reception service catalogue, two of them with no department. Nothing
stopped a second entry with the same name, and there was no way to edit or
retire one.

Existing duplicates are retired, not deleted: the oldest active entry of each
(facility, department-or-Any, case-insensitive name) stays, the rest get
is_active = false. Appointments keep their service_id and the service_name
snapshot they were booked with. Then a partial unique index makes the rule a
guarantee. NULL department ("Any department") is folded to a fixed UUID in the
index, because Postgres treats NULLs as distinct and would let Any-department
duplicates through.
"""

from alembic import op

revision = "0108"
down_revision = "0107"
branch_labels = None
depends_on = None

_ANY = "'00000000-0000-0000-0000-000000000000'::uuid"


def upgrade() -> None:
    op.execute(
        f"""
        UPDATE appointment_services s
           SET is_active = false, updated_at = now()
          FROM (
                SELECT id,
                       row_number() OVER (
                           PARTITION BY facility_id,
                                        coalesce(department_id, {_ANY}),
                                        lower(btrim(name))
                           ORDER BY created_at, id
                       ) AS rn
                  FROM appointment_services
                 WHERE is_active
               ) ranked
         WHERE s.id = ranked.id AND ranked.rn > 1
        """
    )
    op.execute(
        f"""
        CREATE UNIQUE INDEX uq_appointment_services_active_name
            ON appointment_services (facility_id, coalesce(department_id, {_ANY}), lower(btrim(name)))
         WHERE is_active
        """
    )


def downgrade() -> None:
    # The retired duplicates stay retired: which of them were duplicates is
    # not recorded, and reactivating every inactive row would also revive
    # entries someone deactivated on purpose.
    op.execute("DROP INDEX IF EXISTS uq_appointment_services_active_name")
