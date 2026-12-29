"""Reasons that say nothing are refused (HOD-B5 in the sheets of 28 Dec 2026)."""

import pytest
from pydantic import BaseModel, ValidationError

from app.common.given_reason import GivenReason, OptionalReason, clinical_text, given_reason


@pytest.mark.parametrize(
    "junk",
    ["", "  ", "xyz", "ab", "aaaaaaaaaa", "asdf", "asdfghj", "qwerty", "zxcvbnm", "ygujhbhb", "111", "abcd",
     "---a", "...", "x y z", "hhhh hhhh", "kjfdfgh", "AAA", "ab 1", "जज"],
)
def test_a_reason_that_says_nothing_is_refused(junk):
    with pytest.raises(ValueError, match="real words"):
        given_reason(junk)


@pytest.mark.parametrize(
    "said",
    ["LAMA", "NPO", "BP low", "old age", "moved", "Bed 3 leaks", "Bed 3", "ICU floor spill", "वार्ड सफ़ाई", "ब्लड चढ़ा",
     "Patient's wish", "Rh negative", "[QA_TEST] test entry", "Hb 6.2, transfusion", "went home against advice",
     "Dr Sharma asked for it", "mistake", "TB contact", "No bed", "Set up", "ran out", "RTA"],
)
def test_short_but_clear_reasons_are_kept(said):
    assert given_reason(f"  {said} ") == said


def test_an_empty_optional_reason_is_no_reason():
    class Body(BaseModel):
        needed: GivenReason
        extra: OptionalReason = None

    assert Body(needed="Wrong patient", extra="  ").extra is None
    with pytest.raises(ValidationError):
        Body(needed="Wrong patient", extra="xyz")


def test_what_a_patient_is_admitted_for_is_never_judged():
    import uuid

    from app.admissions.schemas import AdmissionCreate, ClinicalDispositionCreate

    ids = {"visit_id": uuid.uuid4(), "ward_id": uuid.uuid4(), "bed_id": uuid.uuid4()}
    assert AdmissionCreate(**ids, reason="?PE").reason == "?PE"
    order = ClinicalDispositionCreate(patient_id=uuid.uuid4(), visit_id=uuid.uuid4(), disposition_type="admit", reason="x")
    assert order.reason == "x"


@pytest.mark.parametrize("note", [".....", "12345", "xyz", "asdfgh", "aaaaaa", "-- --", "  "])
def test_a_clinical_note_that_says_nothing_is_refused(note):
    with pytest.raises(ValueError):
        clinical_text(note)


@pytest.mark.parametrize(
    "note",
    ["HR 88, RR 18", "BP 110/70 mmHg", "Stable", "WNL, NAD", "GCS 15/15", "On O2 2L", "same", "मरीज़ स्थिर है",
     "Temp down, eating", "SpO2 98% RA", "Afebrile"],
)
def test_a_terse_clinical_note_is_kept(note):
    assert clinical_text(f" {note} ") == note
