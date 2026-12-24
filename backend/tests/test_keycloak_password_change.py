"""The Change password button works, and nobody is forced to use it."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def script(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/deploy"))
    import keycloak_password_change

    yield keycloak_password_change
    for name in ("keycloak_password_change", "keycloak_mfa"):
        sys.modules.pop(name, None)


class _Admin:
    def __init__(self, *, registered: bool) -> None:
        self.actions = {"CONFIGURE_TOTP": {"alias": "CONFIGURE_TOTP", "enabled": True, "defaultAction": False}}
        self.users = {
            "new": {"id": "new", "requiredActions": ["UPDATE_PASSWORD", "CONFIGURE_TOTP"]},
            "old": {"id": "old", "requiredActions": []},
        }
        self.log: list[str] = []
        if registered:
            self.post("/register-required-action", {"providerId": "UPDATE_PASSWORD", "name": "x"})
            self.log.clear()

    def get(self, path):
        if path.endswith("/required-actions"):
            return [dict(a) for a in self.actions.values()]
        if "/required-actions/" in path:
            return dict(self.actions[path.rsplit("/", 1)[1]])
        return [dict(u) for u in self.users.values()] if "first=0&" in path else []

    def post(self, path, payload):
        assert path.endswith("/register-required-action")
        self.actions[payload["providerId"]] = {"alias": payload["providerId"], "enabled": True, "defaultAction": False}
        self.log.append("register")

    def put(self, path, payload):
        if "/users/" in path:
            self.users[path.rsplit("/", 1)[1]].update(payload)
            self.log.append("clear")
        else:
            self.actions[path.rsplit("/", 1)[1]] = payload


def test_pending_changes_are_cleared_before_keycloak_can_enforce_them(script):
    admin = _Admin(registered=False)
    script.apply(admin, "healthdoc", "on")
    assert admin.log == ["clear", "register"]
    assert admin.users["new"]["requiredActions"] == ["CONFIGURE_TOTP"]
    action = admin.actions["UPDATE_PASSWORD"]
    assert action["enabled"] is True and action["defaultAction"] is False


@pytest.mark.parametrize(("mode", "registered"), [("status", False), ("on", True)])
def test_nothing_changes_when_asked_for_status_or_already_done(script, mode, registered):
    admin = _Admin(registered=registered)
    script.apply(admin, "healthdoc", mode)
    assert admin.log == []


@pytest.mark.parametrize("realm", ["realm-healthdoc.json", "realm-healthdoc-control.json"])
def test_new_realms_have_the_page_without_forcing_it(realm):
    actions = json.loads((ROOT / "infra/keycloak" / realm).read_text())["requiredActions"]
    [action] = [a for a in actions if a["alias"] == "UPDATE_PASSWORD"]
    assert action["enabled"] is True and action["defaultAction"] is False


@pytest.mark.asyncio
async def test_a_new_account_is_not_made_to_change_its_password(monkeypatch):
    from app.users import service

    sent = []

    class _Response:
        status_code, text = 409, "username"

    class _Client:
        def __init__(self, **_kw): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *_exc): ...
        async def post(self, _url, *, json, **_kw):
            sent.append(json)
            return _Response()

    async def token(_self, _client):
        return "t"

    monkeypatch.setattr(service.httpx, "AsyncClient", _Client)
    monkeypatch.setattr(service.KeycloakAdmin, "_token", token)
    with pytest.raises(service.HTTPException):
        await service.KeycloakAdmin().create_user("new.nurse", "New Nurse", None, "Local-Test-2026!", [])
    assert sent[0]["credentials"][0]["temporary"] is False
