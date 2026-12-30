"""Central settings — every module reads config from here, never os.environ directly."""

from functools import lru_cache
from typing import Literal
from uuid import UUID

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    environment: str = "dev"
    api_prefix: str = "/api/v1"
    #: Which routes this API process serves (docs/control-room-design-2026-10-10.md,
    #: "Deployment"). Like BHAVYA's separate command-centre host:
    #:   all           development and single-host installs: everything
    #:   hospital      the hospitals' API: everything except the control room
    #:   control_room  the state/district control-room server: only /monitor,
    #:                 session audit and health; no clinical, billing or admin route
    api_mode: Literal["all", "hospital", "control_room"] = "all"
    # Enable after migration 0073; Compose enables this on upgraded deployments.
    abdm_callback_evidence_enabled: bool = False

    database_url: str = "postgresql+asyncpg://healthdoc:change-me@localhost:5432/healthdoc"
    #: CA certificate to verify the database server against. Set on the
    #: control-room server, which reaches the hospital's PostgreSQL across the
    #: private network: the connection is then TLS with the certificate and
    #: its host name verified, and a server that cannot prove itself is refused.
    #: Unset: a plain connection, as inside one host's Docker network.
    database_ssl_ca_file: str | None = None
    mongo_uri: str = "mongodb://localhost:27017/healthdoc"
    redis_url: str = "redis://localhost:6379/0"

    jwt_issuer: str = "https://localhost/auth/realms/healthdoc"
    #: Additional issuers to accept, comma-separated. Empty by default.
    #:
    #: Keycloak derives `iss` from the Host header it was reached on, so the
    #: SAME realm mints `https://localhost/...` for a developer and
    #: `https://192.168.7.106/...` for a ward PC on the LAN. One pinned issuer
    #: means whichever address is not pinned gets 401 on every call after a
    #: successful login — the confusing failure this exists to prevent.
    #:
    #: This is not a weakening of token verification. Signatures are checked
    #: against JWKS fetched from `jwt_jwks_url`, a fixed internal endpoint that
    #: does not depend on the token, so an attacker cannot introduce an issuer
    #: here by controlling a Host header. Entries must be listed explicitly;
    #: there is no wildcard, and the empty default keeps single-host
    #: deployments strict.
    jwt_additional_issuers: str = ""
    jwt_jwks_url: str | None = None
    #: CA certificate for jwt_jwks_url when Keycloak is reached over HTTPS with a
    #: private certificate (the control-room server). Only this fetch trusts it;
    #: the process's other HTTPS calls keep the public trust store.
    jwt_jwks_ca_file: str | None = None
    #: Expected `aud` on every access token. Unset disables the check.
    #:
    #: Keycloak only emits a resource-server audience when a client has an
    #: audience protocol mapper, so this stays unset until the realm is
    #: re-imported — enabling it against a realm that does not emit the claim
    #: locks out every user. app/main.py refuses to boot in production while it
    #: is unset, so the permissive default cannot reach production.
    jwt_audience: str | None = None
    oidc_audience: str = "account"
    keycloak_base_url: str = "http://keycloak:8080/auth"
    keycloak_realm: str = "healthdoc"
    #: Realm control-room officers live in. Production sets healthdoc-control, a
    #: separate realm served at the control room's own address, so officers and
    #: hospital staff never share a login (as BHAVYA's command centre). Unset,
    #: officers are created in keycloak_realm: development's single-host stack.
    keycloak_monitor_realm: str | None = None
    #: Whether in-app actions that demand an MFA session (break-glass access, a
    #: HOD's admin_override queue priority) check for an OTP in the token.
    #:
    #: OFF while the product is being tested (Ritik, December 2026): sign-in
    #: asks for no authenticator code, so no token carries `amr=otp` and these
    #: actions could never be used. Set MFA_REQUIRED=true when MFA comes back,
    #: together with `scripts/deploy/keycloak_mfa.py on` for the live realms.
    mfa_required: bool = False
    keycloak_admin: str = "admin"
    keycloak_admin_password: str = "change-me"

    minio_endpoint: str = "localhost:9000"
    # Host[:port], no URL path. Public download signing is always HTTPS and
    # separate from internal storage traffic; never rewrite a signed hostname.
    minio_public_endpoint: str | None = None
    minio_region: str = "us-east-1"
    minio_root_user: str = "healthdoc"
    minio_root_password: str = "change-me"
    minio_bucket_files: str = "hd-files"
    minio_bucket_reports: str = "hd-reports"

    # ClamAV (clamd) that checks every upload. Empty means no scan happens and
    # files are recorded as `skipped`; see app/files/scanner.py.
    clamav_host: str = ""
    clamav_port: int = 3310

    # ABDM v3 OpenAPI paths already include /api/hiecm/gateway/v3. Keep the
    # origin here so joining a path cannot silently produce /gateway/v3/*.
    abdm_gateway_base_url: str = "https://dev.abdm.gov.in"
    # Local crypto executable/artifacts, not an HTTP service. Docker sets both;
    # host test setup may point at an installed JDK and locally built helper.
    healthdoc_java: str = "java"
    healthdoc_ecdh_runtime: str | None = None
    abdm_client_id: str = "change-me"
    #: Our identities ON the gateway, registered with
    #: PUT /api/hiecm/gateway/v3/bridge-service. These are NOT the client id:
    #: one bridge carries many services, and every M2/M3 call has to say which
    #: one is speaking (X-HIP-ID / X-HIU-ID). They also have to match
    #: facilities.hfr_facility_id, or an inbound callback resolves to no
    #: facility and 404s.
    abdm_hip_id: str = "change-me"
    abdm_hiu_id: str = "change-me"
    abdm_client_secret: str = Field(default="change-me", repr=False)
    abdm_hfr_facility_id: str = "change-me"
    #: More facilities of this deployment linked to the same bridge, as HFR
    #: facility ids separated by commas. Each is its own HIP and HIU at NHA,
    #: addressed by that id (X-HIP-ID / X-HIU-ID), the way abdm_hfr_facility_id
    #: is for the first; see integrations/abdm/facilities.py. Empty serves one.
    abdm_additional_hfr_facility_ids: str = ""
    # Consent-manager id sent as X-CM-ID on every gateway call. 'sbx' is the
    # sandbox; production is 'abdm'. Wrong value returns a 400 the gateway
    # does not explain, so it is configuration rather than a constant.
    abdm_x_cm_id: str = "sbx"

    #: Explicit development-only synthetic WellnessRecord context UUIDs. An
    #: allowlisted document may identify its dev.* author by the existing local
    #: account UUID (FHIR AN), never by an invented medical licence (MD).
    #: The transfer worker additionally checks environment, exact sandbox
    #: gateway/CM, author facility/activity and the synthetic document label.
    #: Empty by default; never copy the local opt-in into deployment config.
    abdm_sandbox_local_author_context_ids: tuple[UUID, ...] = ()

    #: Explicit development-only dev.* account UUIDs that may ask for consent
    #: as NHA's published M3 sample requester. The sandbox does not check the
    #: requester against HPR, and M3 cannot be exercised without one; real
    #: deployments use each doctor's own registration. The requester module
    #: additionally checks environment and the exact sandbox gateway/CM.
    #: Empty by default; never copy the local opt-in into deployment config.
    abdm_sandbox_test_requester_user_ids: tuple[UUID, ...] = ()

    #: ABDM's PUBLIC certificate, used to encrypt Aadhaar numbers, mobile
    #: numbers and OTPs before transmission (see abdm/identity/crypto.py).
    #: Public key material, not a secret — but it rotates, so it is
    #: configuration rather than a constant. Accepts a PUBLIC KEY or a
    #: CERTIFICATE block; `\n` escapes are normalised.
    abdm_public_key_pem: str | None = None

    #: ABHA enrolment/login lives on a DIFFERENT host from the HIECM gateway.
    #: The session endpoint is on abdm_gateway_base_url; enrolment is here.
    #: Sandbox and production differ, so neither is hardcoded.
    abdm_abha_base_url: str = "https://abhasbx.abdm.gov.in/abha/api"

    #: v3 enrolment/login paths, relative to abdm_abha_base_url.
    #:
    #: VERIFIED against the sandbox on 2026-08-31 with a real session token.
    #: All four returned HTTP 400 naming the fields they wanted — otpSystem,
    #: scope, authData, consent — which is what a correct path looks like when
    #: you post an empty body to it: the endpoint exists and the auth was
    #: accepted. A wrong path returns 404, as the M2/M3 block below did.
    #:
    #: The original note is kept because it is still the right instinct. They are
    #: settings rather than constants precisely because they are the part of
    #: M1 most likely to be wrong: the previous ABHA call in this repo used
    #: `/v3/hip/token/on-generate`, which is a callback ABDM invokes on a HIP
    #: rather than an endpoint a HIP posts to, and it 401'd silently for the
    #: life of the file. A wrong path here is an env change, not a release.
    abdm_path_enrol_request_otp: str = "/v3/enrollment/request/otp"
    abdm_path_enrol_by_aadhaar: str = "/v3/enrollment/enrol/byAadhaar"
    abdm_path_enrol_auth_by_abdm: str = "/v3/enrollment/auth/byAbdm"
    abdm_path_enrol_suggestion: str = "/v3/enrollment/enrol/suggestion"
    abdm_path_enrol_abha_address: str = "/v3/enrollment/enrol/abha-address"
    #: Driving-licence enrolment (M1 CRT_ABHA_401-411); returns a provisional
    #: enrolment number, not an ABHA number.
    abdm_path_enrol_by_document: str = "/v3/enrollment/enrol/byDocument"
    abdm_path_profile_account: str = "/v3/profile/account"
    abdm_path_profile_abha_card: str = "/v3/profile/account/abha-card"
    abdm_path_login_request_otp: str = "/v3/profile/login/request/otp"
    abdm_path_login_verify: str = "/v3/profile/login/verify"
    abdm_path_login_verify_user: str = "/v3/profile/login/verify/user"
    #: "Find ABHA": the masked profiles on a mobile number, before any OTP
    #: (M1 VRFY_ABHA_302).
    abdm_path_abha_search: str = "/v3/profile/account/abha/search"
    #: ABHA-address (PHR) login is a separate family with its own scope and
    #: token (M1 collection, "ABHA Address Verification via Mobile OTP").
    abdm_path_phr_login_request_otp: str = "/v3/phr/web/login/abha/request/otp"
    abdm_path_phr_login_verify: str = "/v3/phr/web/login/abha/verify"
    abdm_path_phr_profile: str = "/v3/phr/web/login/profile/abha-profile"
    abdm_path_phr_card: str = "/v3/phr/web/login/profile/abha/phr-card"

    #: Aadhaar demographic ABHA creation (M1 CRT_ABHA_301-309, mandatory for
    #: government). Posted to abdm_path_enrol_by_aadhaar with authMethods
    #: ["demo_auth"]. NHA must first grant the client id the
    #: HidIntegratedProgram role and configure a benefit name for the
    #: government programme (requested through the state ABDM nodal officer);
    #: that name is sent as the Benefit-Name header. Unset means the route
    #: refuses rather than calling ABDM without it.
    abdm_benefit_name: str | None = None
    #: JSON file of LGD state and district codes the desk chooses from, written
    #: by scripts/import_lgd_districts.py from HFR (--from-hfr) or the official
    #: LGD directory export.
    #: Demographic creation needs LGD codes and refuses until this is loaded;
    #: codes are never typed in or guessed.
    abdm_lgd_reference_path: str | None = None
    #: Health Facility Registry (M4, HFR). NHA moved the sandbox HFR API to
    #: apihspsbx (v4); the facilitysbx host in the 2024 test-case workbook now
    #: refuses connections. Same gateway session token as every other call.
    abdm_hfr_base_url: str = "https://apihspsbx.abdm.gov.in/v4/int"

    # ------------------------------------------------------------------
    # M2 (HIP) and M3 (HIU) gateway paths, relative to abdm_gateway_base_url.
    #
    # CONFIRMED 2026-09-01 against the sandbox with a real session token, using
    # the official ABDM v3 Postman collection as the source.
    #
    # The probe was an EXISTENCE check, not a method check: GET each path and
    # treat 404 as "no such route" and anything else as "route exists". It is
    # deliberately non-destructive — none of these paths were actually invoked.
    # What came back:
    #
    #   405  the POST-only paths (most of them) — route exists, wrong method
    #   400  /consent/v3/request/init — routed, then rejected the empty request
    #   200  the bridge and certs routes below, where GET IS the real method
    #
    # The ten paths this file carried before all answered 404. A non-404 says a
    # route is there; it does NOT prove the request shape is right, and none of
    # these has yet completed a real exchange with the gateway.
    #
    # The mistake they encoded is worth keeping: we assumed ONE base,
    # /api/hiecm/v3/..., because the session endpoint lives under
    # /api/hiecm/gateway/v3/. ABDM does not work that way — it segments by
    # capability, and the segment is part of the contract:
    #
    #   /api/hiecm/gateway/v3/...                 sessions, bridge, certs
    #   /api/hiecm/hip/v3/...                     HIP-initiated linking
    #   /api/hiecm/user-initiated-linking/v3/...  patient-initiated discovery
    #   /api/hiecm/consent/v3/...                 consent requests and artefacts
    #   /api/hiecm/data-flow/v3/...               health-information transfer
    #   /api/hiecm/patient-share/v3/...           scan-and-share
    #
    # No amount of care on a single prefix would have found this, which is why
    # two guesses were spent before the collection arrived. Do not extend this
    # list by pattern-matching a sibling; check the collection.
    #
    # The trap this repo already fell into once still applies: the old ABHA call
    # used `/v3/hip/token/on-generate`, a callback the gateway invokes ON a HIP,
    # not an endpoint a HIP posts TO. Each path below records its direction.
    # ------------------------------------------------------------------

    #: HIP -> gateway. Link care contexts we already hold to an ABHA address.
    abdm_path_hip_link_add_contexts: str = "/api/hiecm/hip/v3/link/carecontext"
    #: HIP -> gateway. Notify the CM that a care context was added.
    abdm_path_hip_context_notify: str = "/api/hiecm/hip/v3/link/context/notify"
    #: HIP -> gateway. Ask ABDM to text a deep link to a patient who gave a
    #: mobile but no ABHA address (M2 HIP_INIT_NOTIFY_HIECM, "SMS Notify").
    abdm_path_hip_sms_notify: str = "/api/hiecm/hip/v3/link/patient/links/sms/notify2"
    #: HIP -> gateway. Answer a discovery request the gateway sent us.
    abdm_path_hip_on_discover: str = (
        "/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover"
    )
    #: HIP -> gateway. Answer a link-init request.
    abdm_path_hip_on_link_init: str = (
        "/api/hiecm/user-initiated-linking/v3/link/care-context/on-init"
    )
    #: HIP -> gateway. Answer a link-confirm request.
    abdm_path_hip_on_link_confirm: str = (
        "/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm"
    )
    #: HIP -> gateway. Acknowledge a consent notification.
    abdm_path_hip_on_consent_notify: str = "/api/hiecm/consent/v3/request/hip/on-notify"
    #: HIP -> gateway. Acknowledge a health-information request.
    abdm_path_hip_on_hi_request: str = "/api/hiecm/data-flow/v3/health-information/hip/on-request"
    #: HIP -> gateway. Report the outcome of a data push.
    abdm_path_hip_hi_notify: str = "/api/hiecm/data-flow/v3/health-information/notify"
    #: HIP -> gateway. Exchange patient demographics for a link token.
    abdm_path_hip_token_generate: str = "/api/hiecm/v3/token/generate-token"
    #: HIP -> gateway. Acknowledge a scan-and-share patient profile.
    abdm_path_hip_profile_on_share: str = "/api/hiecm/patient-share/v3/on-share"

    #: HIU -> gateway. Ask the consent manager for a new consent.
    abdm_path_hiu_consent_request_init: str = "/api/hiecm/consent/v3/request/init"
    #: HIU -> gateway. Fetch a granted consent artefact by id.
    abdm_path_hiu_consent_fetch: str = "/api/hiecm/consent/v3/fetch"
    #: HIU -> gateway. Ask for the data a consent artefact permits.
    abdm_path_hiu_hi_request: str = "/api/hiecm/data-flow/v3/health-information/request"
    #: HIU -> gateway. Poll a consent request. A backstop for a callback that
    #: never lands, which is otherwise indistinguishable from a patient who has
    #: simply not answered yet.
    abdm_path_hiu_consent_request_status: str = "/api/hiecm/consent/v3/request/status"
    #: HIU -> gateway. Acknowledge a consent notification. Note this is the HIU
    #: sibling of abdm_path_hip_on_consent_notify and takes a LIST where the HIP
    #: one takes an object — ABDM's asymmetry, not ours.
    abdm_path_hiu_on_consent_notify: str = "/api/hiecm/consent/v3/request/hiu/on-notify"

    #: Bridge management. NOT /gateway/v1/bridges — that path answers 403
    #: "900908 API Subscription validation failed" for a sandbox client, which
    #: reads as a missing entitlement and is really a retired API version. The
    #: v3 equivalents below answer 200 with the same credentials and headers.
    #:
    #: Reserved by design: these three (and abdm_path_gateway_certs below) have
    #: NO caller in app/. Bridge provisioning is a one-time operations task run
    #: through scripts/abdm_sandbox.sh, not the running app — so unlike the
    #: abdm_path_hip_*/hiu_* settings, a zero-caller here is expected, not the
    #: dead-limb bug the wiring audit hunts for.
    abdm_path_bridge_services: str = "/api/hiecm/gateway/v3/bridge-services"
    abdm_path_bridge_service: str = "/api/hiecm/gateway/v3/bridge-service"
    abdm_path_bridge_url: str = "/api/hiecm/gateway/v3/bridge/url"
    #: Gateway JWKS discovery endpoint. Reserved, no in-app caller yet: the
    #: published v3 callback contract defines no signature header or canonical
    #: input to verify with these keys, so callback_auth.py cannot use them. This
    #: is the home a callback-signature verifier grows into once NHA publishes a
    #: scheme — the compensating control for the forgeable v3 callback surface
    #: (see docs/ABDM_BREAKING_POINTS_AND_FIX_PLAN.md, F1).
    abdm_path_gateway_certs: str = "/api/hiecm/gateway/v3/certs"

    #: NOTE (2026-08-31): bridge management — PATCH /gateway/v1/bridges and
    #: /bridges/addUpdateServices, the steps in NHA's onboarding email — returns
    #: 403 "900908 API Subscription validation failed" for this client id, with
    #: tokens from BOTH /gateway/v0.5/sessions and /api/hiecm/gateway/v3/sessions
    #: and with the full REQUEST-ID / TIMESTAMP / X-CM-ID header set. That is an
    #: entitlement on the ABDM account, not something configuration can fix:
    #: either register the bridge URL through the sandbox portal, or ask NHA to
    #: add the subscription.
    #:
    #: Shared secret the gateway is expected to present on inbound callbacks.
    #:
    #: None means callbacks are REFUSED, not accepted. See
    #: integrations/abdm/callback_auth.py — an unauthenticated inbound endpoint
    #: that writes consent artefacts and patient data is the single most
    #: dangerous thing in an HIP/HIU integration, and "we could not verify it
    #: yet, so we let it through" is how it gets shipped.
    abdm_callback_shared_secret: str | None = Field(default=None, repr=False)

    #: Our own base URL, given to the gateway so HIPs know where to push data.
    #: Placeholder means HIU data-transfer requests are refused rather than
    #: sent with an address nobody can reach.
    abdm_hiu_callback_base_url: str = "change-me"
    #: Link a record to the patient's verified ABHA as soon as it is saved
    #: (HIP_INTI_LINK_505). False leaves linking to the doctor's own selection.
    abdm_auto_link: bool = True
    #: HTTPS relay owned by the deployment for delivering the HIP's mediated
    #: user-linking OTP. It receives the documented JSON contract from
    #: integrations/abdm/hip/link_otp.py. Unset means the linking callback
    #: fails closed; accepting an unverified confirmation is never a fallback.
    abdm_link_otp_delivery_url: str | None = None
    abdm_link_otp_delivery_token: str | None = Field(default=None, repr=False)
    #: Who sends that OTP: the relay above, or MSG91 directly with the
    #: deployment's DLT-registered template (##OTP## and ##min##).
    abdm_link_otp_sender: Literal["relay", "msg91"] = "relay"
    msg91_auth_key: str | None = Field(default=None, repr=False)
    msg91_otp_template_id: str | None = None
    #: The MSG91 API the template was created under: Flow (SMS templates) or OTP.
    msg91_api: Literal["flow", "otp"] = "flow"
    msg91_base_url: str = "https://control.msg91.com"

    aadhaar_hmac_key: str = "change-me-in-env"
    aadhaar_encryption_key: str = "change-me-in-env"
    aadhaar_hmac_keys_json: str = ""
    aadhaar_encryption_keys_json: str = ""

    aadhaar_hmac_current_key_version: int = 1
    # Drives encrypt_pii's default key version going forward.
    # decrypt_pii reads its version from the ciphertext blob itself,
    # so this setting only affects new encryptions, not decryption.
    aadhaar_encryption_current_key_version: int = 1
    icd11_base_url: str = "http://icd11:80"
    icd11_release: str = "2025-01"
    icd11_linearization: str = "mms"

    # Crypto keys — MUST be base64-encoded 32 random bytes in production.
    # security.py refuses to start if these are still placeholders.
    # Generate: python3 -c "import os, base64; print(base64.b64encode(os.urandom(32)).decode())"
    pii_encryption_key: str = "change-me"
    aadhaar_hmac_key: str = "change-me"

    # CORS — comma-separated extra origins. Default is empty (only Electron + https://localhost).
    # Set to "http://localhost:3000" in .env for Next.js dev; never hardcode dev origins.
    cors_origins: str = ""

    # Where data_access_log rows go when the database write fails
    # (app/consent/access_log_fallback.py). MUST point at a mounted volume in
    # deployment — the whole point is surviving a Postgres outage, and a path
    # inside an ephemeral container filesystem doesn't.
    data_access_log_fallback_path: str = "/var/log/healthdoc/data_access_log_fallback.jsonl"

    # Signs the audit hash chain (app/audit/sealer.py). Required in production:
    # sealing refuses without it. Change the id whenever the key changes.
    audit_signing_key: str | None = Field(default=None, repr=False)
    audit_signer_key_id: str = "hmac-sha256-v2"

    # Off until something receives these events: written with nobody to send them
    # to, they only pile up as "waiting" (app/outbox/service.py::enqueue).
    outbox_events_enabled: bool = False

    # Optional cloud sink for the transactional outbox shipper (scripts/run_background_workers.py).
    # Unset on standalone hospital installations (worker reaps stranded rows without dead-lettering).
    outbox_cloud_endpoint: str | None = None
    outbox_cloud_token: str | None = Field(default=None, repr=False)


def allowed_jwt_issuers(settings: "Settings") -> tuple[str, ...]:
    """Every issuer string a token may legitimately carry.

    Returns a tuple rather than a set because PyJWT accepts any Container[str]
    and a tuple keeps the primary issuer first when this is logged.
    """
    extra = [i.strip() for i in settings.jwt_additional_issuers.split(",") if i.strip()]
    return (settings.jwt_issuer, *[i for i in extra if i != settings.jwt_issuer])


@lru_cache
def get_settings() -> Settings:
    return Settings()
