"""Regressions for the December 2026 QA bug reports (schema-level checks)."""
import pytest
from pydantic import ValidationError

from app.platform.router import PlatformMonitorCreate


def _officer(username: str) -> PlatformMonitorCreate:
    return PlatformMonitorCreate(
        username=username, full_name="District Officer", temporary_password="Temp#2026x",
        state_code="BR", district="Patna",
    )


@pytest.mark.parametrize("bad", ["86496", "1patna", ".cmo", "patna.", "pa", "patna cmo"])
def test_control_room_officer_username_must_start_with_a_letter(bad):
    with pytest.raises(ValidationError):
        _officer(bad)


@pytest.mark.parametrize("good", ["patna.cmo", "mathura_dso", "up-district7"])
def test_control_room_officer_username_accepts_named_logins(good):
    assert _officer(good).username == good
