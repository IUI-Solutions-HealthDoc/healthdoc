#!/usr/bin/env python3
"""Write the settings of a single server from .env.production.example.

Every password and key is generated here. `healthdoc setup` calls this; the
output holds every secret of the site, so it goes into a file only root reads.

    --purpose audit   A site for the security auditor: authenticator codes on,
                      and no NHA credentials.
    --purpose live    A site that takes over an existing database. Some values
                      must then stay what they were, or stored identity numbers
                      can never be read again. --copy-from names a JSON file with
                      the old backend's variables, and this refuses to go on
                      without the ones that matter.

Standard library only: it runs on a new server before anything is installed.
"""
from __future__ import annotations

import argparse
import base64
import json
import re
import secrets
import sys
from pathlib import Path

EXAMPLE = Path(__file__).resolve().parents[2] / ".env.production.example"

#: The first four are only for a control room on a server of its own. The rest
#: docker-compose.cloud.yml sets itself.
NOT_HERE = {"CONTROL_ROOM_HOST", "PRIVATE_BIND_ADDRESS", "PRIVATE_TLS_CERT_PATH", "PRIVATE_TLS_KEY_PATH",
            "MINIO_PUBLIC_ENDPOINT", "NEXT_PUBLIC_API_BASE_URL", "NEXT_PUBLIC_KEYCLOAK_URL"}
#: With these the data in the old database can be read and its audit trail
#: checked, and the copied sign-in database still lets the backend in.
MUST_COPY = ("PII_ENCRYPTION_KEY", "AADHAAR_HMAC_KEY", "AUDIT_SIGNING_KEY", "KEYCLOAK_ADMIN_PASSWORD")
COPY_PREFIXES = ("PII_", "AADHAAR_", "AUDIT_SIGN", "KEYCLOAK_ADMIN", "ABDM_", "MSG91_", "MFA_REQUIRED")

HOST_NAME = re.compile(r"(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}")

GENERATED = {
    # Hexadecimal: some of these sit in a URL or on a command line, where a
    # password that starts with "-" is taken for an option.
    "replace-with-random-password": lambda: secrets.token_hex(24),
    "replace-with-random-secret": lambda: secrets.token_hex(24),
    "replace-with-random-name": lambda: "hd" + secrets.token_hex(9),
    "replace-with-base64-32-byte-key": lambda: base64.b64encode(secrets.token_bytes(32)).decode(),
}
#: NHA's sandbox, without an identity: nothing sent from here is accepted.
SANDBOX = {"ABDM_GATEWAY_BASE_URL": "https://dev.abdm.gov.in",
           "ABDM_ABHA_BASE_URL": "https://abhasbx.abdm.gov.in/abha/api", "ABDM_X_CM_ID": "sbx"}


def example_values(text: str) -> dict[str, str]:
    lines = (line for line in text.splitlines() if re.match(r"[A-Z][A-Z0-9_]*=", line))
    return {name: re.sub(r"\s+#.*$", "", value).strip()
            for name, value in (line.split("=", 1) for line in lines)}


def build(example: str, *, purpose: str, public_host: str, files_host: str, email: str = "",
          extra_hosts: tuple[str, ...] = (), copied: dict[str, str] | None = None) -> dict[str, str]:
    for host in (public_host, files_host, *extra_hosts):
        if not HOST_NAME.fullmatch(host):
            raise ValueError(f"not a host name: {host!r}. Give it without https:// and in small letters.")
    if public_host == files_host:
        raise ValueError("the site and its downloads need two different names")

    values = {name: value for name, value in example_values(example).items() if name not in NOT_HERE}
    for name, value in values.items():
        if value in GENERATED:
            values[name] = GENERATED[value]()
        elif value == "replace-for-environment":
            values[name] = ""
    values |= SANDBOX
    values |= {
        "PUBLIC_HOST": public_host,
        "FILES_HOST": files_host,
        "CERTIFICATE_EMAIL": email,
        "CERTIFICATE_EXTRA_HOSTS": ",".join(extra_hosts),
        "TLS_CERT_PATH": "/srv/healthdoc/tls/fullchain.pem",
        "TLS_KEY_PATH": "/srv/healthdoc/tls/privkey.pem",
        "MFA_REQUIRED": "true",
        "KEYCLOAK_MFA": "on",
    }
    if purpose == "live":
        missing = [name for name in MUST_COPY if not (copied or {}).get(name)]
        if missing:
            raise ValueError("--copy-from lacks " + ", ".join(missing) + ". New values would lock you out of the old data.")
        # A site that never set it has two-factor sign-in off, and moving must not change that.
        values["MFA_REQUIRED"] = "false"
        values |= {name: value for name, value in copied.items() if name.startswith(COPY_PREFIXES)}
        values["KEYCLOAK_MFA"] = "on" if values["MFA_REQUIRED"].lower() == "true" else "off"
    elif copied:
        raise ValueError("--copy-from is only for --purpose live: an audit site shares no secret with any other")

    left = sorted(name for name, value in values.items() if value.startswith("replace"))
    if left:
        raise ValueError("no rule for " + ", ".join(left) + " in .env.production.example")
    return values


def as_line(name: str, value: str) -> str:
    """Docker Compose reads the file. It changes $ and # unless the value is in single quotes."""
    value = value.replace("\r\n", "\n").replace("\n", "\\n")
    if re.fullmatch(r"[\w./:@+=,-]*", value):
        return f"{name}={value}"
    if "'" in value:
        raise ValueError(f"{name} contains a single quote, which this file cannot hold")
    return f"{name}='{value}'"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--purpose", choices=("audit", "live"), required=True)
    parser.add_argument("--public-host", required=True, help="the site's address, e.g. audit.example.org")
    parser.add_argument("--files-host", required=True, help="the address files are downloaded from")
    parser.add_argument("--extra-host", action="append", default=[], help="another address of the same site")
    parser.add_argument("--email", default="", help="where the certificate authority may write to")
    parser.add_argument("--copy-from", type=Path, metavar="JSON", help="the old backend's variables (live only)")
    args = parser.parse_args()
    try:
        values = build(EXAMPLE.read_text(encoding="utf-8"), purpose=args.purpose, public_host=args.public_host,
                       files_host=args.files_host, email=args.email, extra_hosts=tuple(args.extra_host),
                       copied=json.loads(args.copy_from.read_text(encoding="utf-8")) if args.copy_from else None)
        lines = [as_line(name, value) for name, value in values.items()]
    except ValueError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    print(f"# Written by deploy/aws/make_env.py (purpose: {args.purpose}). Holds every secret of this site.")
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
