"""A move is refused until somebody says why (HOD-B12, sheets of 28 Dec 2026)."""
import uuid

import pytest
from pydantic import ValidationError

from app.admissions.schemas import TransferRequest


@pytest.mark.parametrize("body", [{}, {"reason": ""}, {"reason": "   "}, {"reason": "xyz"}, {"reason": None}])
def test_a_move_needs_a_reason(body):
    with pytest.raises(ValidationError):
        TransferRequest(to_ward_id=uuid.uuid4(), to_bed_id=uuid.uuid4(), **body)


def test_a_move_with_a_reason_is_accepted():
    move = TransferRequest(to_ward_id=uuid.uuid4(), to_bed_id=uuid.uuid4(), reason=" Needs ICU care ")
    assert move.reason == "Needs ICU care"
