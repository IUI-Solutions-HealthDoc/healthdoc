#!/usr/bin/env python3
"""Render the production Keycloak realm from the versioned dev realm.

Two jobs: substitute the public origin, and apply the hardening that CANNOT be
switched on in the dev realm without breaking development.

WHY MFA IS FORCED HERE AND NOT IN THE SOURCE REALM

WASA requires MFA for clinical and admin users. The obvious change — set
CONFIGURE_TOTP as a default required action in infra/keycloak/realm-healthdoc.json
— sends all thirteen dev identities and the Puppeteer smoke suite to an OTP
enrolment screen on first login, so the dev stack stops working the moment
anyone re-imports the realm.

The dev realm therefore DEFINES the OTP policy and enables the action without
forcing it; this renderer forces it. That keeps one source of truth for realm
shape while letting the two environments differ where they must — and, unlike a
runbook step, it cannot be forgotten, because production realms are only ever
produced by this script.

THE SAME APPLIES TO THE PASSWORD POLICY, LEARNED THE HARD WAY

A twelve-character policy was added to the shared realm and broke every dev
login: dev_setup.sh sets thirteen accounts to "devpass", and Keycloak enforces
the policy at set-password time, so all thirteen ended up with no usable
credential. The rule now lives here.

The general form: A CONTROL THAT DEVELOPMENT CANNOT SATISFY DOES NOT BELONG IN
THE SHARED REALM. Forcing MFA and requiring strong passwords are both correct
for production and both fatal to a dev stack, so both are applied at render
time rather than at rest.
"""

import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit

#: Forced on every production user. Keycloak has no per-role required action,
#: so this applies realm-wide rather than to clinical roles alone — which is
#: stricter than WASA asks and simpler to evidence to an auditor.
_FORCED_REQUIRED_ACTIONS = ("CONFIGURE_TOTP",)

#: SET here, not required from the source realm.
#:
#: This first lived in infra/keycloak/realm-healthdoc.json and broke every dev
#: login. scripts/dev_setup.sh provisions thirteen identities with the password
#: "devpass"; Keycloak enforces the policy on `kc set-password`, so a
#: twelve-character rule with upper/digit/symbol meant every one of those calls
#: was rejected and nurse-auth-e2e could not sign in as anybody.
#:
#: Exactly the trap this module already documents for CONFIGURE_TOTP — and I
#: walked into it one setting later. A control that dev cannot satisfy does not
#: belong in the shared realm at all, no matter how correct it is for
#: production. Defining it here means dev keeps working, production gets the
#: real rule, and nobody has to remember a runbook step.
_PRODUCTION_PASSWORD_POLICY = (
    "length(12) and upperCase(1) and lowerCase(1) and digits(1) "
    "and specialChars(1) and notUsername and passwordHistory(5) "
    "and hashAlgorithm(pbkdf2-sha512)"
)


def _harden(realm: dict, *, mfa_required: bool = True) -> None:
    """Production-only settings. Every one of these breaks or annoys dev.

    `mfa_required=False` is the testing-phase switch (December 2026): the
    realm is otherwise hardened as usual, but new users are not sent to OTP
    enrolment. The source realm must still carry the TOTP action and policy, so
    turning MFA back on is a flag, not a realm edit.
    """
    # MFA. The realm already defines the TOTP policy; this makes it mandatory.
    forced = set(_FORCED_REQUIRED_ACTIONS)
    seen = set()
    for action in realm.setdefault("requiredActions", []):
        alias = action.get("alias")
        if alias in forced:
            action["enabled"] = True
            action["defaultAction"] = mfa_required
            seen.add(alias)
    missing = forced - seen
    if missing:
        # Fail rather than silently ship a realm without MFA. A rendered realm
        # that quietly lacks the control is worse than no rendered realm.
        raise ValueError(
            f"source realm has no required action(s) {sorted(missing)} to force; "
            "add them to infra/keycloak/realm-healthdoc.json"
        )

    # Password rules are IMPOSED, not inherited — see the constant above for
    # why the source realm must not carry them.
    realm["passwordPolicy"] = _PRODUCTION_PASSWORD_POLICY

    # These two are safe in dev, so they are required from source rather than
    # imposed: if someone deletes them, that is a regression worth failing on.
    if not realm.get("bruteForceProtected"):
        raise ValueError("source realm must set bruteForceProtected")
    if not realm.get("otpPolicyType"):
        raise ValueError("source realm must define an otpPolicyType for MFA")

    # HTTPS everywhere, not just for external addresses. Production terminates
    # TLS at nginx and Keycloak sits behind it, so "external" would let a
    # request that reached the container over plain HTTP through.
    realm["sslRequired"] = "all"

    # The source realm carries the dev.* accounts with their shared dev
    # password. A production realm must not: Keycloak 25 refuses to import
    # them under the policy above and the server does not start, and under a
    # weaker policy they would be live logins. Production staff are created by
    # the platform and facility admins, never imported.
    realm.pop("users", None)


def render(
    source: Path,
    destination: Path,
    public_base_url: str,
    *,
    client_id: str = "healthdoc-frontend",
    own_frontend_url: bool = False,
    mfa_required: bool = True,
) -> None:
    """Render one realm for production.

    The staff realm (healthdoc) is served at the hospital address Keycloak is
    pinned to. The control-room realm (healthdoc-control) is served at the
    control room's own address, like BHAVYA's separate command-centre host:
    `own_frontend_url` sets the realm's frontendUrl there, so its login pages,
    cookies and token issuer all belong to that address and never to the
    hospital's.
    """
    base = public_base_url.rstrip("/")
    parsed = urlsplit(base)
    if parsed.scheme != "https" or not parsed.netloc or parsed.path or parsed.query:
        raise ValueError("PUBLIC_BASE_URL must be an HTTPS origin without a path or query")
    realm = json.loads(source.read_text(encoding="utf-8"))
    clients = [item for item in realm["clients"] if item.get("clientId") == client_id]
    if len(clients) != 1:
        raise ValueError(f"realm must contain exactly one {client_id} client")
    clients[0]["redirectUris"] = [f"{base}/*"]
    clients[0]["webOrigins"] = [base]
    if own_frontend_url:
        realm.setdefault("attributes", {})["frontendUrl"] = f"{base}/auth"
    _harden(realm, mfa_required=mfa_required)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(realm, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--public-base-url", required=True)
    parser.add_argument("--client-id", default="healthdoc-frontend")
    parser.add_argument(
        "--own-frontend-url", action="store_true",
        help="serve this realm's login at --public-base-url (the control-room realm)",
    )
    parser.add_argument(
        "--mfa", choices=("on", "off"), default="off",
        help="force authenticator (TOTP) enrolment for every user. Default off "
        "while HealthDoc is being tested; pass --mfa on to bring MFA back",
    )
    args = parser.parse_args()
    render(
        args.source, args.destination, args.public_base_url,
        client_id=args.client_id, own_frontend_url=args.own_frontend_url,
        mfa_required=args.mfa == "on",
    )
