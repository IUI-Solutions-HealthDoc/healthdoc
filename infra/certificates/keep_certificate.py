"""Get one HTTPS certificate for all of this server's names, and keep it fresh.

Runs in the certbot image (infra/docker-compose.cloud.yml). Let's Encrypt asks
for a file under http://<name>/.well-known/acme-challenge/, which nginx serves
from a folder both containers share.

Let's Encrypt refuses a name for an hour after five failed tries. On a new
server the DNS record often comes later than the server, so this first asks for
such a file itself and calls Let's Encrypt only once every name answers.
"""
from __future__ import annotations

import os
import secrets
import ssl
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

LINEAGE = Path("/etc/letsencrypt/live/healthdoc")
WEBROOT = Path("/var/www/acme")
# nginx has these two mounted as single files, so they are written in place:
# a new file under the same name would never reach it.
INSTALLED = {"fullchain.pem": Path("/tls/tls.crt"), "privkey.pem": Path("/tls/tls.key")}

NOT_READY_WAIT = 60
FAILED_WAIT = 3600
CHECK_EVERY = 12 * 3600


def server_names(env: dict[str, str]) -> list[str]:
    names = [env["PUBLIC_HOST"], env["FILES_HOST"], *env.get("CERTIFICATE_EXTRA_HOSTS", "").split(",")]
    return list(dict.fromkeys(name.strip().lower() for name in names if name.strip()))


def certificate_names() -> set[str]:
    from cryptography import x509

    try:
        certificate = x509.load_pem_x509_certificate((LINEAGE / "cert.pem").read_bytes())
    except FileNotFoundError:
        return set()
    names = certificate.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    return set(names.get_values_for_type(x509.DNSName))


def answers(name: str) -> bool:
    """Whether a request for this name from the internet ends at this server."""
    folder = WEBROOT / ".well-known/acme-challenge"
    folder.mkdir(parents=True, exist_ok=True)
    probe = folder / f"probe-{secrets.token_hex(8)}"
    expected = secrets.token_hex(16)
    probe.write_text(expected)
    # Let's Encrypt follows a redirect to HTTPS and accepts any certificate there.
    anything = ssl.create_default_context()
    anything.check_hostname = False
    anything.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(  # noqa: S310 -- the scheme is fixed
            f"http://{name}/.well-known/acme-challenge/{probe.name}", timeout=10, context=anything,
        ) as response:
            return response.read(100).decode("utf-8", "replace") == expected
    except OSError:
        return False
    finally:
        probe.unlink()


def certbot_command(names: list[str], env: dict[str, str]) -> list[str]:
    command = ["certbot", "certonly", "--non-interactive", "--agree-tos",
               "--cert-name", "healthdoc", "--keep-until-expiring", "--renew-with-new-domains",
               "--webroot", "--webroot-path", str(WEBROOT)]
    email = env.get("CERTIFICATE_EMAIL", "").strip()
    command += ["--email", email] if email else ["--register-unsafely-without-email"]
    if env.get("ACME_SERVER"):
        command += ["--server", env["ACME_SERVER"]]
    for name in names:
        command += ["--domain", name]
    return command


def install() -> None:
    for source, target in INSTALLED.items():
        content = (LINEAGE / source).read_bytes()
        if target.read_bytes() != content:
            target.write_bytes(content)
            print(f"{target.name} updated", flush=True)


def main() -> None:
    names = server_names(dict(os.environ))
    reported: list[str] = []
    while True:
        if certificate_names() != set(names):
            waiting = [name for name in names if not answers(name)]
            if waiting:
                if waiting != reported:
                    print("Waiting for these names to point at this server, with port 80 open: "
                          + ", ".join(waiting), flush=True)
                    reported = waiting
                time.sleep(NOT_READY_WAIT)
                continue
        done = subprocess.run(certbot_command(names, dict(os.environ)), check=False)
        if done.returncode == 0:
            install()
        else:
            print("No certificate this time. Trying again in an hour.", file=sys.stderr, flush=True)
        time.sleep(CHECK_EVERY if done.returncode == 0 else FAILED_WAIT)


if __name__ == "__main__":
    main()
