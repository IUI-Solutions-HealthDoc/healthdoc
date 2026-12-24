#!/usr/bin/env python3
"""Keep a year of sign-in history in a RUNNING Keycloak.

HealthDoc's own audit trail records who signed in, but a failed sign-in never
reaches HealthDoc: only Keycloak sees it, and it kept nothing. CERT-In asks for
180 days of logs, of failed events as well as successful ones. Like
keycloak_mfa.py, this exists because a running realm does not re-read the realm
file.

    status  Print the current state and change nothing.
    on      Keep sign-in events and administrator changes for a year. The
            details of an administrator's change are not kept, because they
            hold the staff member's name, mobile number and email.

Environment: KEYCLOAK_URL, KEYCLOAK_ADMIN, KEYCLOAK_ADMIN_PASSWORD.
"""

import argparse
import os
import sys
import urllib.error

from keycloak_mfa import Admin

YEAR = 365 * 24 * 3600
WANTED = {"eventsEnabled": True, "eventsExpiration": YEAR,
          "adminEventsEnabled": True, "adminEventsDetailsEnabled": False}


def apply(admin: Admin, realm: str, mode: str) -> None:
    path = f"/admin/realms/{realm}"
    current = admin.get(path)
    # Keycloak keeps this one expiry as an attribute of the realm.
    attributes = {**(current.get("attributes") or {}), "adminEventsExpiration": str(YEAR)}
    # The whole realm goes back, not just these settings: Keycloak treats what
    # is missing from the call as cleared, and drops its security headers.
    wanted = {**current, **WANTED, "attributes": attributes}
    print(f"[{realm}] sign-in events kept: {current.get('eventsEnabled')}; "
          f"administrator changes kept: {current.get('adminEventsEnabled')}; set for a year: {wanted == current}")
    if mode == "status" or wanted == current:
        return
    admin.put(path, wanted)
    print(f"[{realm}] sign-in events and administrator changes are now kept for a year")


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
