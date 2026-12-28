"""B2-W2-02: patient search — pure-logic tests (no DB required).
DB-integration tests for search_patients() itself are pending a shared
async-DB test fixture — see note at bottom of file.
"""
from datetime import date, timedelta

import pytest
from pydantic import ValidationError

from app.patients.schemas import PatientSearchRequest
from app.patients.service import compute_check_digit, mask_mobile


def test_mask_mobile_keeps_last_four_digits():
    assert mask_mobile("9876543210") == "******3210"


def test_mask_mobile_none_input():
    assert mask_mobile(None) is None


def test_mask_mobile_short_input_fully_masked():
    assert mask_mobile("123") == "***"


def test_search_request_requires_at_least_one_criterion():
    with pytest.raises(ValidationError):
        PatientSearchRequest()


def test_search_request_requires_dob_with_name():
    with pytest.raises(ValidationError):
        PatientSearchRequest(full_name="Ramesh Kumar")


def test_search_refuses_a_date_of_birth_in_the_future():
    with pytest.raises(ValidationError, match="future"):
        PatientSearchRequest(full_name="Ramesh Kumar", dob=date.today() + timedelta(days=30))


def test_search_request_accepts_name_with_dob():
    req = PatientSearchRequest(full_name="Ramesh Kumar", dob="1990-01-01")
    assert req.full_name == "Ramesh Kumar"


def test_search_request_page_size_capped_at_100():
    with pytest.raises(ValidationError):
        PatientSearchRequest(full_name="test", dob="1990-01-01", page_size=101)


def test_search_request_page_must_be_positive():
    with pytest.raises(ValidationError):
        PatientSearchRequest(full_name="test", dob="1990-01-01", page=0)


def test_search_mobile_is_normalised_to_stored_format():
    request = PatientSearchRequest(mobile="99999 99999")
    assert request.mobile == "+919999999999"


def test_search_uhid_preserves_canonical_separators_and_checks_the_digit():
    body = "IN-TS-TST01-2026-000001"
    valid = f"{body}-{compute_check_digit(body)}"
    assert PatientSearchRequest(uhid=valid.lower()).uhid == valid

    wrong_digit = "0" if valid[-1] != "0" else "1"
    with pytest.raises(ValidationError):
        PatientSearchRequest(uhid=f"{body}-{wrong_digit}")


def test_search_uhid_accepts_valid_thid():
    thid = "TH-JPR001-260919-0001"
    assert PatientSearchRequest(uhid=thid.lower()).uhid == thid


# --- Not yet covered: search_patients() itself ---
# Needs a real Postgres session (trigram similarity, joins, sequences aren't
# mockable meaningfully). No async-DB test fixture exists anywhere in the
# repo yet (conftest.py only has a plain TestClient, no DB). A team decision
# is needed on the test-DB pattern before writing integration tests here —
# e.g. a fixture spinning up a disposable scratch Postgres container, or
# something else, so future DB-dependent tests follow one consistent approach.
