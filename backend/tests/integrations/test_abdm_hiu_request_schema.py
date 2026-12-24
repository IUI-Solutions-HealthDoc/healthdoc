"""The purpose we accept must be the purpose shown by the consent manager."""
from datetime import UTC, datetime, timedelta
from typing import get_args

import pytest
from pydantic import ValidationError

from app.integrations.abdm.hiu.gateway import PURPOSES
from app.integrations.abdm.hiu.router import ConsentRequestIn


def _payload(purpose):
    now = datetime.now(UTC)
    return dict(
        abha_address="synthetic@sbx", purpose_code=purpose,
        hi_types=["Prescription"], date_range_from=now - timedelta(days=1),
        date_range_to=now, requested_expiry=now + timedelta(days=1),
    )


@pytest.mark.parametrize("purpose", ["PUBHLTH", "HPAYMT", "DSRCH", "anything"])
def test_a_purpose_no_treating_doctor_has_is_refused_before_recording(purpose):
    with pytest.raises(ValidationError):
        ConsentRequestIn.model_validate(_payload(purpose))


def test_every_purpose_a_doctor_may_choose_has_the_words_the_patient_reads():
    offered = get_args(ConsentRequestIn.model_fields["purpose_code"].annotation)
    assert set(offered) == set(PURPOSES)
    for purpose in offered:
        assert ConsentRequestIn.model_validate(_payload(purpose)).purpose_code == purpose
