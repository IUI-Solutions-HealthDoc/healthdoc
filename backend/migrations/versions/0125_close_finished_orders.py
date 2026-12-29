"""Close lab and radiology orders whose results were released.

Releasing a result never closed its order, so each one stayed on the ward's list
of pending orders. New orders are closed when the last result is released
(app/orders/progress.py); this closes the ones from before, with the time and
the person of the released result.

Revision ID: 0125
Revises: 0124
Create Date: 2026-12-29
"""

from __future__ import annotations

from alembic import op

revision = "0125"
down_revision = "0124"
branch_labels = None
depends_on = None

FINISHED = """
WITH items AS (
    SELECT li.order_id, li.status, r.updated_at AS done_at, r.created_by AS done_by
    FROM lab_order_items li
    LEFT JOIN lab_results r ON r.lab_order_item_id = li.id AND r.is_current
    UNION ALL
    SELECT ri.order_id, ri.status, p.created_at, p.created_by
    FROM radiology_order_items ri
    LEFT JOIN radiology_reports p ON p.radiology_order_item_id = ri.id AND p.is_current
), finished AS (
    SELECT order_id,
           max(done_at) FILTER (WHERE status = 'released') AS done_at,
           (array_agg(done_by ORDER BY done_at DESC) FILTER (WHERE status = 'released' AND done_by IS NOT NULL))[1] AS done_by
    FROM items
    GROUP BY order_id
    HAVING bool_and(status IN ('released', 'cancelled')) AND bool_or(status = 'released')
)
"""

CLOSE = FINISHED + """
UPDATE orders o
SET status = 'completed', completed_at = f.done_at, completed_by = f.done_by
FROM finished f
WHERE o.id = f.order_id
  AND o.status NOT IN ('completed', 'cancelled')
  AND o.completed_at IS NULL
  AND f.done_at IS NOT NULL AND f.done_by IS NOT NULL
"""

REOPEN = FINISHED + """
UPDATE orders o
SET status = CASE WHEN o.accepted_at IS NULL THEN 'placed' ELSE 'accepted' END,
    completed_at = NULL, completed_by = NULL
FROM finished f
WHERE o.id = f.order_id AND o.status = 'completed'
  AND o.completed_at = f.done_at AND o.completed_by = f.done_by
"""


def upgrade() -> None:
    op.execute(CLOSE)


def downgrade() -> None:
    # The version before never closed these orders, so it gets them open again.
    op.execute(REOPEN)
