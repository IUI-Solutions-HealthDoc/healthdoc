"""Keycloak Admin API sync — users exist in BOTH Keycloak (credentials/roles)
and Postgres (profile). Create/disable flows go through here."""
from typing import TypedDict
from urllib.parse import quote

import httpx
from fastapi import HTTPException

from app.common.config import get_settings


class KeycloakUser(TypedDict):
    id: str
    username: str
    full_name: str | None
    email: str | None
    enabled: bool


def _parse_keycloak_user(raw: dict) -> KeycloakUser:
    first = str(raw.get("firstName") or "").strip()
    last = str(raw.get("lastName") or "").strip()
    # create_user stores "-" when a user has a single-word name.
    parts = [part for part in (first, "" if last == "-" else last) if part]
    email_raw = raw.get("email")
    email = str(email_raw).strip() if isinstance(email_raw, str) and email_raw.strip() else None
    return KeycloakUser(
        id=str(raw["id"]),
        username=str(raw.get("username") or ""),
        full_name=" ".join(parts) or None,
        email=email,
        enabled=bool(raw.get("enabled", True)),
    )


class KeycloakAdmin:
    def __init__(self, realm: str | None = None) -> None:
        s = get_settings()
        self.base = s.keycloak_base_url.rstrip("/")
        self.realm = realm or s.keycloak_realm
        self.admin_user = s.keycloak_admin
        self.admin_password = s.keycloak_admin_password

    async def _token(self, client: httpx.AsyncClient) -> str:
        resp = await client.post(
            f"{self.base}/realms/master/protocol/openid-connect/token",
            data={
                "grant_type": "password",
                "client_id": "admin-cli",
                "username": self.admin_user,
                "password": self.admin_password,
            },
        )
        if resp.status_code != 200:
            raise HTTPException(502, "Keycloak admin auth failed")
        return resp.json()["access_token"]

    async def create_user(
        self, username: str, full_name: str, email: str | None,
        temporary_password: str, roles: list[str],
    ) -> str:
        """Creates the Keycloak user + assigns realm roles. Returns keycloak_sub."""
        async with httpx.AsyncClient(timeout=10) as client:
            try:
                token = await self._token(client)
                headers = {"Authorization": f"Bearer {token}"}
                base = f"{self.base}/admin/realms/{self.realm}"

                first, _, last = full_name.partition(" ")
                resp = await client.post(f"{base}/users", headers=headers, json={
                    "username": username,
                    "email": email,
                    "firstName": first,
                    "lastName": last or "-",
                    "enabled": True,
                    # Not "temporary": that forces a change at the next sign-in,
                    # and the owner chose a Change password link instead
                    # (15 Dec 2026).
                    "credentials": [{"type": "password", "value": temporary_password,
                                     "temporary": False}],
                })
            except httpx.HTTPError as exc:
                raise HTTPException(503, "Identity service is temporarily unreachable. Try again shortly.") from exc

            if resp.status_code == 409:
                body_lower = resp.text.lower()
                if "email" in body_lower:
                    raise HTTPException(
                        409,
                        {"code": "email_in_use", "message": "An account with this email already exists."},
                    )
                raise HTTPException(
                    409,
                    {"code": "username_in_use", "message": f"Keycloak user '{username}' already exists"},
                )
            if resp.status_code == 400:
                detail_text = ""
                try:
                    parsed = resp.json()
                    if isinstance(parsed, dict):
                        detail_text = str(
                            parsed.get("errorMessage")
                            or parsed.get("error_description")
                            or parsed.get("error")
                            or ""
                        )
                except ValueError:
                    detail_text = resp.text[:200]
                lower = detail_text.lower()
                if "password" in lower or "policy" in lower:
                    raise HTTPException(
                        422,
                        {
                            "code": "password_policy_violation",
                            "message": (
                                "Temporary password does not meet the password policy. "
                                "Use at least 12 characters with uppercase, lowercase, a digit, "
                                "and a special character, and do not include the username."
                            ),
                        },
                    )
                if "email" in lower:
                    raise HTTPException(
                        422,
                        {
                            "code": "invalid_email",
                            "message": "Enter a valid email address or leave the email field blank.",
                        },
                    )
                raise HTTPException(
                    422,
                    {
                        "code": "invalid_user_details",
                        "message": "Account details were rejected by the identity provider. Check username, email, and password.",
                    },
                )
            if resp.status_code not in (200, 201):
                raise HTTPException(502, f"Keycloak user create failed: {resp.text[:200]}")
            sub = resp.headers["Location"].rsplit("/", 1)[-1]

            if roles:
                all_roles = (await client.get(f"{base}/roles", headers=headers)).json()
                wanted = [r for r in all_roles if r["name"] in roles]
                missing = set(roles) - {r["name"] for r in wanted}
                if missing:
                    raise HTTPException(422, f"Unknown realm roles: {sorted(missing)}")
                resp = await client.post(
                    f"{base}/users/{sub}/role-mappings/realm", headers=headers, json=wanted
                )
                if resp.status_code not in (200, 204):
                    raise HTTPException(502, "Keycloak role assignment failed")
            return sub

    async def update_user(
        self,
        keycloak_sub: str,
        *,
        full_name: str | None = None,
        email: str | None = None,
        update_email: bool = False,
    ) -> None:
        """Sync edited profile name/email to Keycloak so tokens and login identity stay in step."""
        encoded_sub = quote(keycloak_sub, safe="")
        async with httpx.AsyncClient(timeout=10) as client:
            try:
                token = await self._token(client)
                headers = {"Authorization": f"Bearer {token}"}
                base = f"{self.base}/admin/realms/{self.realm}"

                existing_resp = await client.get(f"{base}/users/{encoded_sub}", headers=headers)
                if existing_resp.status_code == 404:
                    return
                if existing_resp.status_code != 200:
                    raise HTTPException(502, "Keycloak user lookup failed")

                body = existing_resp.json()
                if not isinstance(body, dict):
                    raise HTTPException(502, "Keycloak user lookup returned invalid payload")

                if full_name is not None:
                    first, _, last = full_name.strip().partition(" ")
                    body["firstName"] = first
                    body["lastName"] = last or "-"
                if update_email:
                    body["email"] = email

                put_resp = await client.put(
                    f"{base}/users/{encoded_sub}",
                    headers=headers,
                    json=body,
                )
            except httpx.HTTPError as exc:
                raise HTTPException(
                    503, "Identity service is temporarily unreachable. Try again shortly."
                ) from exc

            if put_resp.status_code == 409:
                raise HTTPException(
                    409,
                    {"code": "email_in_use", "message": "An account with this email already exists."},
                )
            if put_resp.status_code == 400:
                raise HTTPException(
                    422,
                    {
                        "code": "invalid_user_details",
                        "message": "Profile update was rejected by the identity provider. Check name and email.",
                    },
                )
            if put_resp.status_code not in (200, 204):
                raise HTTPException(502, f"Keycloak user update failed: {put_resp.text[:200]}")

    async def list_users_with_role(self, role: str) -> list[KeycloakUser]:
        """Return every Keycloak user holding the given realm role (paginated)."""
        page_size = 200
        users: list[KeycloakUser] = []
        encoded_role = quote(role, safe="")
        async with httpx.AsyncClient(timeout=10) as client:
            try:
                token = await self._token(client)
                headers = {"Authorization": f"Bearer {token}"}
                base = f"{self.base}/admin/realms/{self.realm}"
                offset = 0
                for _ in range(50):
                    resp = await client.get(
                        f"{base}/roles/{encoded_role}/users",
                        headers=headers,
                        params={"first": offset, "max": page_size},
                    )
                    if resp.status_code == 404:
                        return []
                    if resp.status_code != 200:
                        raise HTTPException(502, "Keycloak role user lookup failed")
                    batch = resp.json()
                    if not isinstance(batch, list) or not batch:
                        break
                    for item in batch:
                        if isinstance(item, dict) and item.get("id"):
                            users.append(_parse_keycloak_user(item))
                    if len(batch) < page_size:
                        break
                    offset += page_size
            except httpx.HTTPError as exc:
                raise HTTPException(
                    503, "Identity service is temporarily unreachable. Try again shortly."
                ) from exc
        return users

    async def get_user_with_role(
        self,
        keycloak_sub: str,
        role: str,
        *,
        forbid_roles: tuple[str, ...] = (),
    ) -> KeycloakUser | None:
        """Fetch a user by subject only if they hold `role` and none of `forbid_roles`."""
        encoded_sub = quote(keycloak_sub, safe="")
        async with httpx.AsyncClient(timeout=10) as client:
            try:
                token = await self._token(client)
                headers = {"Authorization": f"Bearer {token}"}
                base = f"{self.base}/admin/realms/{self.realm}"
                user_resp = await client.get(f"{base}/users/{encoded_sub}", headers=headers)
                if user_resp.status_code == 404:
                    return None
                if user_resp.status_code != 200:
                    raise HTTPException(502, "Keycloak user lookup failed")
                roles_resp = await client.get(
                    f"{base}/users/{encoded_sub}/role-mappings/realm",
                    headers=headers,
                )
                if roles_resp.status_code == 404:
                    return None
                if roles_resp.status_code != 200:
                    raise HTTPException(502, "Keycloak role lookup failed")
            except httpx.HTTPError as exc:
                raise HTTPException(
                    503, "Identity service is temporarily unreachable. Try again shortly."
                ) from exc
            role_names = {
                str(r.get("name"))
                for r in (roles_resp.json() or [])
                if isinstance(r, dict) and r.get("name")
            }
            if role not in role_names or any(r in role_names for r in forbid_roles):
                return None
            return _parse_keycloak_user(user_resp.json())

    async def set_enabled(self, keycloak_sub: str, enabled: bool) -> None:
        encoded_sub = quote(keycloak_sub, safe="")
        async with httpx.AsyncClient(timeout=10) as client:
            try:
                token = await self._token(client)
                resp = await client.put(
                    f"{self.base}/admin/realms/{self.realm}/users/{encoded_sub}",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"enabled": enabled},
                )
            except httpx.HTTPError as exc:
                raise HTTPException(
                    503, "Identity service is temporarily unreachable. Try again shortly."
                ) from exc
            if resp.status_code == 404:
                raise HTTPException(404, {"code": "user_not_found", "message": "Account not found"})
            if resp.status_code not in (200, 204):
                raise HTTPException(502, "Keycloak enable/disable failed")
