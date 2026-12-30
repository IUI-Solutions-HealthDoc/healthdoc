"""What the public web server refuses, hides and allows on the sign-in pages."""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SHARED = (ROOT / "infra/nginx/nginx.conf").read_text()
EDGES = {
    name: (ROOT / name).read_text()
    for name in (
        "infra/nginx/conf.d/healthdoc.conf",
        "infra/nginx/prod-conf.d/healthdoc.conf",
        "deploy/railway/nginx/healthdoc.conf.template",
    )
}
THEME = ROOT / "infra/keycloak/themes/healthdoc/login"


def _block(text: str, location: str) -> str:
    return text.split(f"location {location} {{", 1)[1].split("\n    }", 1)[0]


@pytest.mark.parametrize("name", EDGES)
def test_sign_in_pages_refuse_inline_scripts_and_outside_hosts(name):
    auth = _block(EDGES[name], "/auth/")
    [policy] = re.findall(r'Content-Security-Policy "([^"]+)"', auth)
    directives = dict(part.strip().split(" ", 1) for part in policy.split(";") if part.strip())
    assert directives["script-src"] == "$healthdoc_auth_scripts"
    assert "https://" not in policy and "unsafe-eval" not in policy
    assert {"form-action", "base-uri", "object-src", "frame-ancestors"} <= directives.keys()


@pytest.mark.parametrize("name", EDGES)
def test_every_header_set_on_sign_in_pages_replaces_the_one_keycloak_sends(name):
    auth = _block(EDGES[name], "/auth/")
    sent = set(re.findall(r"add_header (\S+)", auth))
    assert sent == set(re.findall(r"proxy_hide_header (\S+);", auth))


def test_only_the_hidden_keycloak_frames_may_run_inline_scripts():
    block = re.search(r"map \$uri \$healthdoc_auth_scripts \{(.+?)\n    \}", SHARED, re.S)[1]
    assert re.search(r"""default\s+"'self'";""", block)
    [pattern] = re.findall(r'"~(\S+)"', block)
    base = "/auth/realms/healthdoc/"
    for allowed in ("3p-cookies/step1.html", "3p-cookies/step2.html", "login-status-iframe.html"):
        assert re.search(pattern, f"{base}protocol/openid-connect/{allowed}")
    for refused in ("protocol/openid-connect/auth", "login-actions/authenticate", "protocol/openid-connect/logout"):
        assert not re.search(pattern, base + refused)


def test_the_sign_in_theme_carries_its_own_scripts_and_fonts():
    page = (THEME / "login.ftl").read_text()
    assert not re.search(r"\son\w+=", page), "the policy refuses inline handlers"
    assert not re.search(r"<script(?![^>]*\ssrc=)", page)
    for css in (THEME / "resources").rglob("*.css"):
        assert not re.search(r"""url\(["']?(https?:)?//""", css.read_text()), css
    for font in re.findall(r'url\("([^"]+)"\)', (THEME / "resources/fonts/fonts.css").read_text()):
        assert (THEME / "resources/fonts" / font).is_file()


def test_a_connection_lasts_for_more_than_a_few_screens():
    """At nginx's default of 1000 requests a desk could lose one every twenty screens."""
    [limit] = re.findall(r"^\s*keepalive_requests (\d+);", SHARED, re.M)
    assert int(limit) == 10000


def test_a_rate_limited_request_is_not_reported_as_an_outage():
    assert "limit_req_status 429;" in SHARED


@pytest.mark.parametrize("name", [name for name in EDGES if "conf.d/" not in name or "prod" in name])
def test_public_pages_have_the_lower_limit_and_admin_stays_closed(name):
    assert "limit_req zone=public_api" in _block(EDGES[name], "/api/v1/public/")
    # ^~ or the frame pages' pattern could never be tightened without opening these.
    for closed in ("^~ /auth/admin/", "^~ /auth/realms/master/"):
        assert re.search(re.escape(f"location {closed}") + r" \{ return 40[34]; \}", EDGES[name])


@pytest.mark.parametrize("name", [name for name in EDGES if "infra/nginx/conf.d" not in name])
def test_the_edge_adds_no_fixed_script_policy_and_no_address_the_caller_typed(name):
    config = re.sub(r"(?m)^\s*#.*$", "", EDGES[name])
    server_level = re.sub(r"location [^{]+\{.*?\}", "", config, flags=re.S)
    assert "Content-Security-Policy" not in server_level, "frontend/src/proxy.ts sends one with a nonce"
    # The audit trail records an address from this header.
    assert "proxy_set_header X-Forwarded-For $remote_addr;" in config
    assert "$proxy_add_x_forwarded_for" not in config
