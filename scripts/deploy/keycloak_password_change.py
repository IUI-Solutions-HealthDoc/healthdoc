#!/usr/bin/env python3
"""Make the "Change password" button work on a RUNNING Keycloak.

The button opens Keycloak's own change-password page. Realms created before
24 December 2026 never registered that page, so Keycloak sent people straight
back and nobody could change a password. Like keycloak_mfa.py, this exists
because a running realm does not re-read the realm file.

Nobody is made to change a password at sign-in (the owner's decision,
15 December 2026). Accounts created with a temporary password carry a pending
change that Keycloak has been ignoring; registering the page would start
enforcing it, so those are cleared first.

    status  Print the current state and change nothing.
    on      Clear pending changes, then register the page.

Environment: KEYCLOAK_URL, KEYCLOAK_ADMIN, KEYCLOAK_ADMIN_PASSWORD.
"""

import argparse
import os
import sys
import urllib.error

from keycloak_mfa import Admin, _users

ACTION = "UPDATE_PASSWORD"


def apply(admin: Admin, realm: str, mode: str) -> None:
    path = f"/admin/realms/{realm}/authentication"
    registered = {a["alias"]: a for a in admin.get(f"{path}/required-actions")}
    pending = [u for u in _users(admin, realm) if ACTION in u.get("requiredActions", [])]
    enabled = registered.get(ACTION, {}).get("enabled", False)
    print(f"[{realm}] change-password page available: {enabled}; accounts with a pending change: {len(pending)}")
    if mode == "status" or enabled:
        # Once the page works, a pending change is one an administrator asked for.
        return
    for user in pending:
        left = [a for a in user["requiredActions"] if a != ACTION]
        admin.put(f"/admin/realms/{realm}/users/{user['id']}", {"requiredActions": left})
    if ACTION not in registered:
        admin.post(f"{path}/register-required-action", {"providerId": ACTION, "name": "Update Password"})
    action = admin.get(f"{path}/required-actions/{ACTION}")
    admin.put(f"{path}/required-actions/{ACTION}", {**action, "enabled": True, "defaultAction": False})
    print(f"[{realm}] change-password page is now available; pending changes cleared: {len(pending)}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("mode", choices=("status", "on"))
    parser.add_argument("--realm", action="append", help="repeatable; default healthdoc")
    args = parser.parse_args()
    try:
        admin = Admin(os.environ.get("KEYCLOAK_URL", "http://localhost:8080/auth"),
                      os.environ.get("KEYCLOAK_ADMIN", "admin"),
                      os.environ["KEYCLOAK_ADMIN_PASSWORD"])
        for realm in args.realm or ["healthdoc"]:
            apply(admin, realm, args.mode)
    except KeyError as missing:
        if missing.args != ("KEYCLOAK_ADMIN_PASSWORD",):
            raise
        print("KEYCLOAK_ADMIN_PASSWORD is required", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as error:
        print(f"Keycloak refused {error.url}: HTTP {error.code}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
