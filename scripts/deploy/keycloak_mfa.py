#!/usr/bin/env python3
"""Switch sign-in MFA (authenticator codes) off or on in a RUNNING Keycloak.

Why this exists: the rendered realm (render_keycloak_realm.py) is only read
when Keycloak imports a realm that does not exist yet. A live deployment keeps
its realm in Keycloak's own database, so changing the renderer alone changes
nothing for people already signing in. This script makes the same switch on a
live realm through the admin REST API.

    off   No user is asked for an authenticator code at sign-in, and nobody is
          sent to authenticator enrolment. Existing authenticators are KEPT,
          not deleted, so `on` later restores them without anyone re-enrolling.
    on    The OTP step of the sign-in flow is conditional again (asked of every
          user with an authenticator) and enrolment is forced for every user
          who has none, as the production realm renders with --mfa on. It also
          makes Keycloak say in the token that a code was used. Without that,
          the API refuses everyone who opens emergency access, so run `on` for
          a new installation too.
    status  Print the current state and change nothing.

Testing phase (December 2026): run `off` against healthdoc and
healthdoc-control. Bring MFA back with `on` plus MFA_REQUIRED=true on the API.

Environment: KEYCLOAK_URL (e.g. http://localhost:8080/auth), KEYCLOAK_ADMIN,
KEYCLOAK_ADMIN_PASSWORD. Standard library only, so it runs anywhere Python does.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

OTP_ACTION = "CONFIGURE_TOTP"
OTP_FORM = "auth-otp-form"
# The names Keycloak gives these two settings of a sign-in step.
SAYS, FOR_SECONDS = "default.reference.value", "default.reference.maxAge"


class Admin:
    def __init__(self, base: str, user: str, password: str) -> None:
        self.base = base.rstrip("/")
        body = urllib.parse.urlencode({
            "grant_type": "password", "client_id": "admin-cli",
            "username": user, "password": password,
        }).encode()
        token = self._call("POST", "/realms/master/protocol/openid-connect/token", body,
                           {"Content-Type": "application/x-www-form-urlencoded"})
        self.headers = {"Authorization": f"Bearer {token['access_token']}",
                        "Content-Type": "application/json"}

    def _call(self, method: str, path: str, body: bytes | None, headers: dict):
        request = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read()
        return json.loads(raw) if raw else None

    def get(self, path: str):
        return self._call("GET", path, None, self.headers)

    def put(self, path: str, payload) -> None:
        self._call("PUT", path, json.dumps(payload).encode(), self.headers)

    def post(self, path: str, payload) -> None:
        self._call("POST", path, json.dumps(payload).encode(), self.headers)


def _otp_steps(executions: list[dict]) -> list[dict]:
    """The executions that make sign-in ask for a code.

    Keycloak's browser flow asks for OTP inside a CONDITIONAL subflow ("Browser
    - Conditional OTP"): disabling that subflow is what stops the prompt, and
    setting it back to CONDITIONAL restores it exactly. An OTP form sitting
    directly in a non-conditional parent is switched itself.
    """
    steps = []
    for index, execution in enumerate(executions):
        if execution.get("providerId") != OTP_FORM:
            continue
        parent = None
        for earlier in reversed(executions[:index]):
            if earlier.get("level", 0) < execution.get("level", 0):
                parent = earlier
                break
        if (parent and parent.get("authenticationFlow")
                and parent.get("requirement") in ("CONDITIONAL", "DISABLED")):
            steps.append(parent)
        else:
            steps.append(execution)
    return steps


def _put_code_in_token(admin: Admin, realm: str, flow_path: str, session_seconds: int) -> None:
    """Make `amr` in the token say "otp" when this sign-in asked for a code."""
    path = f"/admin/realms/{realm}/authentication"
    wanted = {SAYS: "otp", FOR_SECONDS: str(session_seconds)}
    for step in admin.get(flow_path):
        if step.get("providerId") != OTP_FORM:
            continue
        config_id = step.get("authenticationConfig")
        if not config_id:
            admin.post(f"{path}/executions/{step['id']}/config", {"alias": "otp-reference", "config": wanted})
        else:
            config = admin.get(f"{path}/config/{config_id}")
            if config["config"] == {**config["config"], **wanted}:
                continue
            admin.put(f"{path}/config/{config_id}", {**config, "config": {**config["config"], **wanted}})
        print(f"[{realm}] a sign-in with a code is now recorded in the token")


def _users(admin: Admin, realm: str):
    first = 0
    while True:
        page = admin.get(f"/admin/realms/{realm}/users?first={first}&max=100&briefRepresentation=false")
        if not page:
            return
        yield from page
        first += len(page)


def apply(admin: Admin, realm: str, mode: str) -> None:
    rep = admin.get(f"/admin/realms/{realm}")
    flow = rep.get("browserFlow") or "browser"
    flow_path = f"/admin/realms/{realm}/authentication/flows/{urllib.parse.quote(flow, safe='')}/executions"
    steps = _otp_steps(admin.get(flow_path))
    action = admin.get(f"/admin/realms/{realm}/authentication/required-actions/{OTP_ACTION}")

    print(f"[{realm}] sign-in flow '{flow}': "
          + (", ".join(f"{s.get('displayName')}={s.get('requirement')}" for s in steps) or "no OTP step"))
    print(f"[{realm}] {OTP_ACTION}: enabled={action.get('enabled')} default={action.get('defaultAction')}")
    if mode == "status":
        pending = sum(1 for u in _users(admin, realm) if OTP_ACTION in u.get("requiredActions", []))
        print(f"[{realm}] users with authenticator enrolment pending: {pending}")
        return

    for step in steps:
        wanted = "DISABLED" if mode == "off" else (
            "CONDITIONAL" if step.get("authenticationFlow") else "REQUIRED")
        if step.get("requirement") != wanted:
            admin.put(flow_path, {**step, "requirement": wanted})
            print(f"[{realm}] {step.get('displayName')}: {step.get('requirement')} -> {wanted}")

    if mode == "on":
        # Emergency access asks the token, for as long as a sign-in can last.
        _put_code_in_token(admin, realm, flow_path, rep.get("ssoSessionMaxLifespan") or 36000)

    want_default = mode == "on"
    if action.get("defaultAction") != want_default or not action.get("enabled"):
        admin.put(f"/admin/realms/{realm}/authentication/required-actions/{OTP_ACTION}",
                  {**action, "enabled": True, "defaultAction": want_default})
        print(f"[{realm}] {OTP_ACTION} default action -> {want_default}")

    changed = 0
    for user in _users(admin, realm):
        actions = list(user.get("requiredActions", []))
        if mode == "off" and OTP_ACTION in actions:
            actions.remove(OTP_ACTION)
        elif mode == "on" and OTP_ACTION not in actions:
            creds = admin.get(f"/admin/realms/{realm}/users/{user['id']}/credentials")
            if any(c.get("type") == "otp" for c in creds):
                continue
            actions.append(OTP_ACTION)
        else:
            continue
        admin.put(f"/admin/realms/{realm}/users/{user['id']}", {"requiredActions": actions})
        changed += 1
    print(f"[{realm}] users updated: {changed} (authenticators kept)")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("mode", choices=("off", "on", "status"))
    parser.add_argument("--realm", action="append",
                        help="realm to switch (repeatable). Default: healthdoc and, "
                        "if it exists, healthdoc-control")
    args = parser.parse_args()
    try:
        admin = Admin(os.environ.get("KEYCLOAK_URL", "http://localhost:8080/auth"),
                      os.environ.get("KEYCLOAK_ADMIN", "admin"),
                      os.environ["KEYCLOAK_ADMIN_PASSWORD"])
        realms = args.realm
        if not realms:
            names = {r["realm"] for r in admin.get("/admin/realms")}
            realms = [r for r in ("healthdoc", "healthdoc-control") if r in names]
        for realm in realms:
            apply(admin, realm, args.mode)
    except KeyError:
        print("KEYCLOAK_ADMIN_PASSWORD is required", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as error:
        print(f"Keycloak refused {error.url}: HTTP {error.code}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
