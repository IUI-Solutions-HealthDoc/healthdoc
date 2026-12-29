"""Order in which the lab and radiology worklists show their items."""
from sqlalchemy import case

from app.orders.models import Order

#: Nothing is left to do on these, so their priority no longer matters.
_FINISHED = ("released", "cancelled")


def urgent_first(item):
    """Unfinished STAT items first, then urgent ones, then the newest.

    A list by time alone puts a STAT order on page two on a busy day.
    """
    waiting = item.status.notin_(_FINISHED)
    return (
        case(
            (waiting & (Order.priority == "stat"), 0),
            (waiting & (Order.priority == "urgent"), 1),
            else_=2,
        ),
        item.created_at.desc(),
        item.id,
    )
