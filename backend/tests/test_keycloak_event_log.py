"""Failed sign-ins are kept: only Keycloak sees them."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
YEAR = 31536000


@pytest.fixture
def script(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/deploy"))
    import keycloak_event_log

    yield keycloak_event_log
    for name in ("keycloak_event_log", "keycloak_mfa"):
        sys.modules.pop(name, None)


class _Admin:
    def __init__(self) -> None:
        self.realm = {"realm": "healthdoc", "eventsEnabled": False, "adminEventsEnabled": False,
                      "browserSecurityHeaders": {"xFrameOptions": "SAMEORIGIN"},
                      "attributes": {"frontendUrl": "https://x.test/auth"}}
        self.puts = 0

    def get(self, path):
        assert path == "/admin/realms/healthdoc"
        return json.loads(json.dumps(self.realm))

    def put(self, path, payload):
        assert path == "/admin/realms/healthdoc"
        self.realm = payload
        self.puts += 1


def test_the_switch_changes_only_the_event_settings_and_only_once(script):
    admin = _Admin()
    script.apply(admin, "healthdoc", "status")
    assert admin.puts == 0
    script.apply(admin, "healthdoc", "on")
    script.apply(admin, "healthdoc", "on")
    assert admin.puts == 1
    # Keycloak clears what a call leaves out, its security headers included.
    assert admin.realm == {
        "realm": "healthdoc", "browserSecurityHeaders": {"xFrameOptions": "SAMEORIGIN"},
        "eventsEnabled": True, "eventsExpiration": YEAR,
        "adminEventsEnabled": True, "adminEventsDetailsEnabled": False,
        "attributes": {"frontendUrl": "https://x.test/auth", "adminEventsExpiration": str(YEAR)},
    }


@pytest.mark.parametrize("realm", ["realm-healthdoc.json", "realm-healthdoc-control.json"])
def test_new_realms_keep_a_year_without_the_staff_details(realm):
    source = json.loads((ROOT / "infra/keycloak" / realm).read_text())
    assert source["eventsEnabled"] is True and source["eventsExpiration"] == YEAR
    assert source["adminEventsEnabled"] is True and source["adminEventsDetailsEnabled"] is False
    assert source["attributes"]["adminEventsExpiration"] == str(YEAR)
