"""scripts/deploy/keycloak_mfa.py: switching sign-in MFA on a live realm.

Runs against a fake admin API shaped like Keycloak 25's default browser flow,
so it checks what the script would send without a Keycloak server.
"""

import importlib.util
from pathlib import Path

MODULE = Path(__file__).parents[2] / "scripts" / "deploy" / "keycloak_mfa.py"
SPEC = importlib.util.spec_from_file_location("keycloak_mfa", MODULE)
assert SPEC and SPEC.loader
mfa = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mfa)


def _browser_flow() -> list[dict]:
    """Keycloak's built-in browser flow, as GET .../flows/browser/executions lists it."""
    return [
        {"id": "cookie", "level": 0, "providerId": "auth-cookie", "requirement": "ALTERNATIVE"},
        {"id": "idp", "level": 0, "providerId": "identity-provider-redirector",
         "requirement": "ALTERNATIVE"},
        {"id": "forms", "level": 0, "authenticationFlow": True, "displayName": "forms",
         "requirement": "ALTERNATIVE"},
        {"id": "password", "level": 1, "providerId": "auth-username-password-form",
         "requirement": "REQUIRED"},
        {"id": "cond-otp", "level": 1, "authenticationFlow": True,
         "displayName": "Browser - Conditional OTP", "requirement": "CONDITIONAL"},
        {"id": "configured", "level": 2, "providerId": "conditional-user-configured",
         "requirement": "REQUIRED"},
        {"id": "otp", "level": 2, "providerId": "auth-otp-form", "requirement": "REQUIRED"},
    ]


class FakeAdmin:
    def __init__(self, users: list[dict], otp_users: set[str]) -> None:
        self.flow = _browser_flow()
        self.action = {"alias": "CONFIGURE_TOTP", "enabled": True, "defaultAction": True}
        self.users = users
        self.otp_users = otp_users
        self.puts: list[tuple[str, dict]] = []
        self.config: dict | None = None

    def get(self, path: str):
        if path == "/admin/realms/healthdoc":
            return {"realm": "healthdoc", "browserFlow": "browser", "ssoSessionMaxLifespan": 28800}
        if path.endswith("/authentication/config/otp-config"):
            return dict(self.config)
        if path.endswith("/flows/browser/executions"):
            return [dict(e) for e in self.flow]
        if path.endswith("/required-actions/CONFIGURE_TOTP"):
            return dict(self.action)
        if "/users?first=" in path:
            return [dict(u) for u in self.users] if path.split("first=")[1].startswith("0&") else []
        if path.endswith("/credentials"):
            user_id = path.split("/users/")[1].split("/")[0]
            return [{"type": "password"}] + ([{"type": "otp"}] if user_id in self.otp_users else [])
        raise AssertionError(path)

    def post(self, path: str, payload: dict) -> None:
        assert path.endswith("/authentication/executions/otp/config")
        self.config = payload
        self.flow[-1]["authenticationConfig"] = "otp-config"

    def put(self, path: str, payload: dict) -> None:
        self.puts.append((path, payload))
        if path.endswith("/authentication/config/otp-config"):
            self.config = payload
        elif path.endswith("/flows/browser/executions"):
            for execution in self.flow:
                if execution["id"] == payload["id"]:
                    execution["requirement"] = payload["requirement"]
        elif path.endswith("/required-actions/CONFIGURE_TOTP"):
            self.action = payload
        else:
            user_id = path.rsplit("/", 1)[1]
            for user in self.users:
                if user["id"] == user_id:
                    user["requiredActions"] = payload["requiredActions"]


def _users() -> list[dict]:
    return [
        {"id": "enrolled", "requiredActions": []},
        {"id": "pending", "requiredActions": ["CONFIGURE_TOTP", "UPDATE_PASSWORD"]},
        {"id": "fresh", "requiredActions": []},
    ]


def test_off_disables_the_otp_subflow_and_clears_pending_enrolment() -> None:
    admin = FakeAdmin(_users(), otp_users={"enrolled"})
    mfa.apply(admin, "healthdoc", "off")

    by_id = {e["id"]: e["requirement"] for e in admin.flow}
    assert by_id["cond-otp"] == "DISABLED"
    assert by_id["otp"] == "REQUIRED"  # the subflow is the switch, not its form
    assert by_id["password"] == "REQUIRED"
    assert admin.action["defaultAction"] is False and admin.action["enabled"] is True
    actions = {u["id"]: u["requiredActions"] for u in admin.users}
    assert actions["pending"] == ["UPDATE_PASSWORD"]  # other actions are left alone
    # No credential is ever deleted: the only user writes are requiredActions.
    assert all(set(p) == {"requiredActions"} for path, p in admin.puts if "/users/" in path)


def test_on_after_off_restores_the_conditional_otp_and_forces_enrolment() -> None:
    admin = FakeAdmin(_users(), otp_users={"enrolled"})
    mfa.apply(admin, "healthdoc", "off")
    mfa.apply(admin, "healthdoc", "on")

    assert {e["id"]: e["requirement"] for e in admin.flow}["cond-otp"] == "CONDITIONAL"
    assert admin.action["defaultAction"] is True
    actions = {u["id"]: u["requiredActions"] for u in admin.users}
    assert actions["enrolled"] == []  # already has an authenticator
    assert "CONFIGURE_TOTP" in actions["fresh"]
    assert "CONFIGURE_TOTP" in actions["pending"]


def test_on_records_the_code_in_the_token_for_a_whole_session() -> None:
    """The API opens emergency access only for a token that says "otp"."""
    admin = FakeAdmin(_users(), otp_users=set())
    mfa.apply(admin, "healthdoc", "on")
    wanted = {"default.reference.value": "otp", "default.reference.maxAge": "28800"}
    assert admin.config["config"] == wanted

    admin.config = {"alias": "x", "config": {"default.reference.value": "old", "kept": "1"}}
    mfa.apply(admin, "healthdoc", "on")
    assert admin.config == {"alias": "x", "config": {**wanted, "kept": "1"}}
    admin.puts.clear()
    mfa.apply(admin, "healthdoc", "on")
    assert admin.puts == []


def test_status_changes_nothing() -> None:
    admin = FakeAdmin(_users(), otp_users=set())
    mfa.apply(admin, "healthdoc", "status")
    assert admin.puts == [] and admin.config is None
