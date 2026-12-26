"""The audit trail records the visitor's address, and a visitor cannot choose it."""
import re
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request
from httpx import ASGITransport, AsyncClient
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.audit import session_router
from app.auth.deps import get_current_user
from app.common.client_address import client_address
from app.common.db import get_db

ROOT = Path(__file__).resolve().parents[2]
VISITOR, PROXY, TYPED = "203.0.113.9", "10.0.0.5", "198.51.100.66"
RAILWAY = ("deploy/railway/nginx/healthdoc.conf.template", "deploy/railway/files/files.conf.template")
PROXIES = (
    "deploy/railway/nginx/healthdoc.conf.template",
    "infra/nginx/conf.d/healthdoc.conf",
    "infra/control-room/nginx/control-room.conf",
)


def _request(forwarded: str | None, peer: str | None = PROXY) -> Request:
    headers = [] if forwarded is None else [(b"x-forwarded-for", forwarded.encode())]
    return Request({"type": "http", "headers": headers, "client": (peer, 1) if peer else None})


@pytest.mark.parametrize("forwarded, recorded", [
    (VISITOR, VISITOR),
    (f"{TYPED}, {VISITOR}", VISITOR),
    (f"{TYPED},{VISITOR}", VISITOR),
    ("2001:db8::7", "2001:db8::7"),
    (None, PROXY),
    ("", PROXY),
    ("not-an-address", None),
    (f"{VISITOR}, ", None),
])
def test_only_the_entry_our_own_nginx_wrote_is_recorded(forwarded, recorded):
    assert client_address(_request(forwarded)) == recorded


@pytest.mark.parametrize("peer", [None, "testclient"])
def test_a_request_without_an_address_is_recorded_without_one(peer):
    assert client_address(_request(None, peer)) is None


@pytest.mark.parametrize("event", ["login", "logout"])
@pytest.mark.parametrize("trust_forwarded", [False, True], ids=["default", "FORWARDED_ALLOW_IPS=*"])
async def test_signing_in_and_out_record_the_visitor_and_not_the_proxy(monkeypatch, event, trust_forwarded):
    seen = {}

    async def actor(*_):
        return SimpleNamespace(id=uuid.uuid4(), facility_id=uuid.uuid4())

    async def record(_db, **fields):
        seen.update(fields)

    async def signed_out(_session_id):
        return None

    monkeypatch.setattr(session_router, "_session_actor", actor)
    monkeypatch.setattr(session_router, "sign_out", signed_out)
    monkeypatch.setattr(session_router.events, f"log_{event}", record)
    app = FastAPI()
    app.include_router(session_router.router)
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(session_id="s", roles=[], sub="x")
    app.dependency_overrides[get_db] = lambda: None
    served = ProxyHeadersMiddleware(app, trusted_hosts="*") if trust_forwarded else app

    async with AsyncClient(transport=ASGITransport(served, client=(PROXY, 1)), base_url="http://t") as http:
        response = await http.post(
            f"/audit/session/{event}", headers={"X-Forwarded-For": f"{TYPED}, {VISITOR}"}
        )
    assert response.status_code == 202
    assert seen["ip_address"] == VISITOR


def test_no_module_works_the_address_out_for_itself():
    # The callback modules keep forwarded headers as claims, never as the visitor.
    allowed = {"common/client_address.py", "integrations/abdm/callback_auth.py",
               "integrations/abdm/callback_evidence.py"}
    app = ROOT / "backend/app"
    found = {
        str(path.relative_to(app)) for path in app.rglob("*.py")
        if re.search(r"""\bclient\.host\b|["']x-(forwarded-for|real-ip)["']""", path.read_text(), re.I)
    }
    assert found <= allowed


@pytest.mark.parametrize("name", PROXIES)
def test_nginx_replaces_the_forwarded_address_the_visitor_sent(name):
    config = re.sub(r"(?m)^\s*#.*$", "", (ROOT / name).read_text())
    assert re.findall(r"proxy_set_header\s+X-Forwarded-For\s+(\S+);", config) == ["$remote_addr"]


@pytest.mark.parametrize("name", RAILWAY)
def test_railway_names_the_visitor_in_x_real_ip(name):
    config = re.sub(r"(?m)^\s*#.*$", "", (ROOT / name).read_text())
    assert re.findall(r"real_ip_header\s+(\S+);", config) == ["X-Real-IP"]
