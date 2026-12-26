"""The internet address a request came from, for the audit trail."""
from __future__ import annotations

import ipaddress

from fastapi import Request


def client_address(request: Request) -> str | None:
    """The visitor's address as our own nginx saw it, or None.

    nginx is the only proxy in front of this server, so the LAST entry of
    X-Forwarded-For is the one it wrote. Anything before that is whatever the
    caller typed. Reading the first entry let a caller choose the address the
    audit trail records.

    The columns are inet, so a value that is not an address is dropped: a
    missing address must not fail the clinical write it belongs to.
    """
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        candidate = forwarded.rsplit(",", 1)[-1].strip()
    else:
        candidate = request.client.host if request.client else ""
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None
