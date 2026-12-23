"""The course total behind the first-dispense limit."""

from decimal import Decimal

import pytest

from app.pharmacy.course import course_quantity


@pytest.mark.parametrize(
    "form, strength, dosage, frequency, days, expected",
    [
        ("tablet", "500mg", "1 tab", "BD", 5, 10),
        ("tablet", "500mg", "500 mg", "BD", 5, 10),
        ("tablet", "500mg", "1 g", "TDS", 3, 18),
        ("tablet", "5mg", "2.5 mg", "OD", 5, 3),
        ("capsule", None, "2 caps", "QID", 2, 16),
        ("tablet", "500mg", "1-0-1", "BD", 5, 10),
        ("tablet", "500mg", "500 mg", "1-1-1", 5, 15),
        ("tablet", "500mg", "0.5-0-0.5", "BD", 5, 5),
        ("tablet", "500mg", "1 tab", "STAT", None, 1),
    ],
)
def test_a_readable_line_adds_up(form, strength, dosage, frequency, days, expected):
    assert course_quantity(
        form=form, strength=strength, dosage=dosage, frequency=frequency, duration_days=days
    ) == Decimal(expected)


@pytest.mark.parametrize(
    "form, strength, dosage, frequency, days",
    [
        ("syrup", "125mg/5ml", "5 ml", "BD", 5),
        ("injection", "10mg/ml", "10 mg", "OD", 3),
        ("tablet", "500mg", "1 tab", "SOS", 5),
        ("tablet", "500mg", "1 tab", "BD", None),
        ("tablet", None, "500 mg", "BD", 5),
        ("tablet", "100mg/0.5mg", "100 mg", "OD", 30),
        ("tablet", "500mg", None, "BD", 5),
        ("tablet", "500mg", "as directed", "BD", 5),
        (None, "500mg", "1 tab", "BD", 5),
    ],
)
def test_an_unreadable_line_is_not_guessed(form, strength, dosage, frequency, days):
    assert course_quantity(
        form=form, strength=strength, dosage=dosage, frequency=frequency, duration_days=days
    ) is None
