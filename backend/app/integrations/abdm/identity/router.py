"""ABHA capture endpoint (B1-W6-01).

Captures/links an ABHA to a patient: verifies with the ABDM gateway (graceful
degradation if unreachable), stores the returned linking token ENCRYPTED
(key-versioned, common/security.py), and enqueues an outbox event so the link
syncs to the cloud. Never stores the token in plaintext.

Follows the same graceful-degradation pattern as integrations/icd11/client.py:
a rural facility going offline must not break registration.
"""

import base64
import logging
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, require_roles
from app.common import captcha
from app.common.clinical_write import clinical_write
from app.common.config import get_settings
from app.common.db import get_db
from app.common.enums import AbhaProfileTokenKind, IdentityStatus
from app.common.idempotency import RequiredIdempotencyKey
from app.common.security import current_aes_key_version, decrypt_pii, encrypt_pii, keyed_digest
from app.integrations.abdm.client import (
    AbdmAuthError,
    AbdmNotConfigured,
    AbdmRejected,
    AbdmUnavailable,
    get_abdm_client,
    safe_failure_summary,
)
from app.integrations.abdm.identity import lgd, otp_session, registration
from app.integrations.abdm.identity import service as identity_service
from app.integrations.abdm.identity.crypto import AbdmPublicKeyMissing
from app.integrations.abdm.identity.enrolment_consent import (
    DeclarationRefused,
    EnrolmentConsent,
    accept_declaration,
    consent_metadata,
    declaration,
)
from app.integrations.abdm.identity.formatting import hyphenate_abha
from app.integrations.abdm.identity.otp_session import (
    OtpPurpose,
    OtpSessionMismatch,
    OtpSessionNotFound,
)
from app.integrations.abdm.identity.registration import RegistrationOffer
from app.outbox.service import enqueue
from app.patients.models import Patient
from app.users.models import Facility, User

log = logging.getLogger("healthdoc.abdm")
router = APIRouter(prefix="/abdm/abha", tags=["abdm"])
DbSession = Annotated[AsyncSession, Depends(get_db)]

#: The ABDM v3 path that verifies an ABHA number, relative to
#: `abdm_abha_base_url` — NOT the gateway base. Confirmed against the sandbox
#: on 2026-09-01; the same path on the gateway base answers 503.
#:
#: It held None for months rather than a guess, because the previous value was
#: `/v3/hip/token/on-generate` — a callback the gateway invokes ON a HIP, not
#: something a HIP posts to. A plausible constant is worse than an absent one.
#:
#: Three things about this endpoint are not guessable and each fails quietly if
#: got wrong, so all three are pinned by tests:
#:   * the body key is `ABHANumber`, capitalised. `abhaNumber` returns
#:     400 "Invalid ABHA Number", which reads like bad input, not a bad key.
#:   * the value must be HYPHENATED (91-0000-0000-0001). We store the number
#:     stripped, so it has to be re-formatted on the way out; the stripped form
#:     also returns 400 "Invalid ABHA Number".
#:   * an absent ABHA is 404 with code ABDM-1114 "User not found" — a real
#:     answer, not a transport failure, and it must not be logged as an outage.
_VERIFY_PATH: str | None = "/v3/profile/login/search"

#: ABDM's "this ABHA does not exist" answer. Distinct from a gateway outage.
_ABHA_NOT_FOUND_CODE = "ABDM-1114"


async def _verify_with_gateway(abha_number: str) -> dict | None:
    """Verify an ABHA with the gateway. None means "not verified".

    WHAT THIS USED TO DO, AND WHY IT MATTERS
    ----------------------------------------
    This built its own httpx call and sent `abdm_client_secret` in an
    `Authorization: Bearer` header. The client secret is what you EXCHANGE for a
    session token; it is not one. Every such call 401s — so ABHA verification had
    never once succeeded, against the sandbox or anything else.

    Nobody noticed because the old error handling ended in a bare
    `except Exception: return None` that logged "proceeding offline". A
    permanently broken integration and a facility with no internet produced
    identical logs and identical behaviour. That is the whole lesson here:
    graceful degradation that cannot distinguish "down" from "wrong" is not
    resilience, it is a silencer.

    It failed CLOSED, which is the one piece of luck — `gateway_verified` was
    always False, so the caller marked patients `identity_unverified` rather
    than falsely verified. No bad data was written. The cost was a dead feature
    and a client secret on the wire in a form that could never authenticate.

    WHAT IT DOES NOW
    ----------------
    Goes through `AbdmClient`, which is the only thing in this codebase allowed
    to talk to the gateway: it obtains a real session token, caches it, sends
    REQUEST-ID / TIMESTAMP / X-CM-ID, and raises a typed error per failure mode.

    Three outcomes are now distinguishable in the logs, where before there was
    one: not configured, gateway unavailable, and gateway said no.

    `_VERIFY_PATH` is pinned to the sandbox endpoint and contract-tested. A
    transport outage still records the number as unverified; the OTP flows
    below are the path that can produce a verified patient identity.
    """
    # Ordered most-certain-first: an unknown path and absent credentials are
    # both facts we hold locally, and neither should reach the network.
    if _VERIFY_PATH is None:
        log.info(
            "ABDM verify path not yet set from the v3 spec — "
            "ABHA recorded without gateway verification"
        )
        return None

    client = get_abdm_client()

    # Unconfigured is not a failure, and must not put a placeholder secret on
    # the wire. Checked here rather than caught as AbdmNotConfigured so the
    # request is never built at all.
    if not client.is_configured:
        log.info("ABDM not configured — ABHA recorded without gateway verification")
        return None

    try:
        response = await client.request(
            "POST",
            # Absolute URL: enrolment and verification live on the ABHA host,
            # while the client's base is the gateway. Same pattern as
            # identity/service.py.
            f"{get_settings().abdm_abha_base_url.rstrip('/')}{_VERIFY_PATH}",
            json={"ABHANumber": hyphenate_abha(abha_number)},
        )
    except AbdmNotConfigured:
        log.info("ABDM not configured — ABHA recorded without gateway verification")
        return None
    except AbdmUnavailable:
        # The genuine offline case this endpoint's degradation was written for.
        log.warning("ABDM gateway unavailable — ABHA recorded unverified")
        return None
    except AbdmAuthError:
        # Ours to fix, not the network's. Logged at ERROR so it stops hiding
        # inside the offline case the way the old code let it.
        log.error("ABDM rejected our credentials — ABHA verification is DOWN, not offline")
        return None
    except AbdmRejected as exc:
        # 404 ABDM-1114 is ABDM saying "no such ABHA" — a successful lookup with
        # a negative result. Logged apart from a decline so an unverifiable
        # number is not read as an integration fault. Status and error code
        # only; the body can carry PHI.
        if exc.status_code == 404:
            log.info("ABDM: no such ABHA (%s) — recorded unverified", _ABHA_NOT_FOUND_CODE)
        else:
            log.warning("ABDM declined ABHA verification (%s)", exc.status_code)
        return None

    body = response.body
    # A 2xx whose body is not an object is not a verification. Returning it
    # would make `gateway_result is not None` true on a bare `null` or `""`.
    if not isinstance(body, dict):
        log.warning(
            "ABDM returned %s with a non-object body — treating as unverified", response.status_code
        )
        return None
    return body


class AbhaOut(BaseModel):
    patient_id: uuid.UUID
    abha_number: str | None

    model_config = {"from_attributes": True}


def _normalise_abha(raw: str) -> str:
    """ABHA numbers are quoted with or without hyphens; store one form."""
    return raw.replace("-", "").strip()


async def _get_patient_or_404(
    db: AsyncSession, patient_id: uuid.UUID, facility_id: uuid.UUID
) -> Patient:
    """404 rather than 403 for another facility's patient — a 403 confirms the
    row exists, which is enough to probe for patients across facilities."""
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.facility_id != facility_id:
        raise HTTPException(404, {"code": "patient_not_found"})
    return patient


@router.get(
    "/patients/{patient_id}/abha",
    response_model=AbhaOut,
    dependencies=[Depends(require_roles("doctor", "nurse", "receptionist", "admin"))],
)
async def get_abha(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> AbhaOut:
    """Read a patient's linked ABHA. Facility-scoped via _get_patient_or_404."""
    patient = await _get_patient_or_404(db, patient_id, current_db_user.facility_id)
    return AbhaOut(patient_id=patient.id, abha_number=patient.abha_number)


class AbhaUnlinkRequest(BaseModel):
    reason: str = Field(min_length=10, max_length=500)

    @field_validator("reason")
    @classmethod
    def _reason_has_content(cls, value: str) -> str:
        value = value.strip()
        if len(value) < 10:
            raise ValueError("reason must be at least 10 characters")
        return value


@router.delete(
    "/patients/{patient_id}/abha",
    response_model=AbhaOut,
    dependencies=[Depends(require_roles("receptionist", "admin"))],
)
async def unlink_abha(
    patient_id: uuid.UUID,
    payload: AbhaUnlinkRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> AbhaOut:
    """Unlink an ABHA, clearing the encrypted token with it.

    All three columns go together. Clearing abha_number alone would leave
    abha_linking_token_encrypted and abha_linking_key_version populated — an
    encrypted ABDM token for a link that no longer exists, which is the exact
    half-record state 0030's both-or-neither CHECK exists to prevent, and a
    DPDP problem besides: we would be retaining an identity credential after
    the relationship it belonged to was severed.

    "verified" came from that ABHA's OTP proof, so it goes with the link. The
    audit row records who unlinked and why, but not the ABHA number: audit_logs
    is append-only, and an identifier copied there could never be erased.
    """
    patient = (
        await db.execute(
            select(Patient)
            .where(
                Patient.id == patient_id,
                Patient.facility_id == current_db_user.facility_id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if patient is None:
        raise HTTPException(404, {"code": "patient_not_found"})

    if patient.abha_number is None and patient.abha_address is None:
        raise HTTPException(
            409,
            {
                "code": "no_abha_linked",
                "message": "Patient has no ABHA linked",
            },
        )

    old_identity_status = patient.identity_status
    patient.abha_number = None
    patient.abha_address = None
    patient.abha_linking_token_encrypted = None
    patient.abha_linking_key_version = None
    patient.abha_profile_token_encrypted = None
    patient.abha_profile_token_key_version = None
    patient.abha_profile_token_kind = AbhaProfileTokenKind.ABHA.value
    patient.abha_linked_at = None
    if patient.identity_status == IdentityStatus.VERIFIED.value:
        patient.identity_status = IdentityStatus.IDENTITY_UNVERIFIED.value
    patient.updated_by = current_db_user.id
    await db.flush()

    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.UPDATE,
        resource_type="patients",
        user_id=current_db_user.id,
        resource_id=patient.id,
        patient_id=patient.id,
        old_value={"abha_linked": True, "identity_status": old_identity_status},
        new_value={"abha_linked": False, "identity_status": patient.identity_status},
        reason=f"ABHA unlinked: {payload.reason}",
    )

    await enqueue(
        db,
        aggregate_type="patient",
        aggregate_id=str(patient.id),
        event_type="abha_unlinked",
        payload={},
        sensitivity="important",
        facility_id=current_db_user.facility_id,
    )
    await db.refresh(patient)
    return AbhaOut(patient_id=patient.id, abha_number=None)


# ---------------------------------------------------------------- M1 flows
#
# Creating an ABHA (Aadhaar + OTP) and proving an existing one (ABHA + OTP).
# Both are two-legged: request, then verify. Our session id is what the client
# holds between the legs — ABDM's transaction id never leaves the server,
# because a client holding it could replay it against ABDM directly.
#
# Gated to the desk that actually registers patients. Not admin: an
# administrator is not the person with the patient in front of them, and an
# identity flow completed by someone who never met them is exactly the
# attribution gap this codebase has fixed three times elsewhere.


class EnrolmentConsentIn(BaseModel):
    granted: bool
    code: str
    version: str
    language: str = "en"
    #: The desk's tick on each of NHA's published statements, by id.
    statements: dict[str, bool]
    #: Digest of the declaration the desk displayed, from GET /enrol/consent.
    #: A different digest means the text changed (staff or patient name,
    #: facility ownership) after it was shown, so the ticks are not recorded.
    declaration_sha256: str = Field(min_length=64, max_length=64)


class AadhaarOtpRequest(BaseModel):
    #: Twelve digits. Encrypted before transmission and never stored.
    aadhaar: str = Field(min_length=12, max_length=12, pattern=r"^\d{12}$")
    patient_id: uuid.UUID
    consent: EnrolmentConsentIn


class AbhaLoginOtpRequest(BaseModel):
    """Exactly one identifier. Address and mobile may return several accounts."""

    abha_number: str | None = None
    #: Twelve digits. Encrypted before transmission and never stored.
    aadhaar: str | None = Field(default=None, min_length=12, max_length=12, pattern=r"^\d{12}$")
    abha_address: str | None = Field(default=None, min_length=3, max_length=120)
    mobile: str | None = Field(default=None, pattern=r"^\d{10}$")
    #: With `abha_address` only: prove it with the ABHA mobile OTP or an
    #: Aadhaar OTP (workbook VRFY_ABHA_202 / VRFY_ABHA_102).
    address_otp: Literal["mobile", "aadhaar"] = "mobile"
    #: None before the person is registered: the proof then fills the
    #: registration form instead of being bound to a chart.
    patient_id: uuid.UUID | None = None
    #: Required with `mobile` (M1 VRFY_ABHA_301 "Captcha preferred"): the
    #: challenge from GET /captcha and the characters the desk read from it.
    captcha_id: str | None = Field(default=None, max_length=64)
    captcha_answer: str | None = Field(default=None, max_length=16)

    @model_validator(mode="after")
    def _exactly_one_identifier(self) -> "AbhaLoginOtpRequest":
        present = [value for value in (self.abha_number, self.aadhaar, self.abha_address, self.mobile) if value is not None]
        if len(present) != 1:
            raise ValueError("provide exactly one of abha_number, aadhaar, abha_address or mobile")
        if self.address_otp != "mobile" and self.abha_address is None:
            raise ValueError("address_otp applies only to an ABHA address")
        return self


class OtpResendRequest(BaseModel):
    """Ask for a fresh OTP within the same desk attempt. The identifier is
    re-supplied because the session never stored it."""

    session_id: str
    patient_id: uuid.UUID | None = None
    abha_number: str | None = None
    aadhaar: str | None = Field(default=None, min_length=12, max_length=12, pattern=r"^\d{12}$")
    abha_address: str | None = Field(default=None, min_length=3, max_length=120)
    mobile: str | None = Field(default=None, pattern=r"^\d{10}$")

    @model_validator(mode="after")
    def _exactly_one_identifier(self) -> "OtpResendRequest":
        present = [value for value in (self.abha_number, self.aadhaar, self.abha_address, self.mobile) if value is not None]
        if len(present) != 1:
            raise ValueError("provide exactly one of abha_number, aadhaar, abha_address or mobile")
        return self


class OtpVerifyRequest(BaseModel):
    session_id: str
    #: Exactly six digits, as every M1 OTP case asks (CRT_ABHA_105, VRFY_ABHA_101).
    otp: str = Field(pattern=r"^\d{6}$")
    #: Enrolment only — the mobile to attach to the new ABHA.
    mobile: str | None = Field(default=None, pattern=r"^\d{10}$")


class OtpRequestedOut(BaseModel):
    session_id: str
    masked_mobile: str | None = None
    #: Fresh OTP requests still available for this desk attempt.
    resends_remaining: int = otp_session.MAX_RESENDS


class EnrolmentMobileOtpRequest(BaseModel):
    session_id: str
    patient_id: uuid.UUID
    mobile: str = Field(pattern=r"^\d{10}$")


class EnrolmentAddressSubmit(BaseModel):
    session_id: str
    patient_id: uuid.UUID
    abha_address: str = Field(min_length=3, max_length=120)


class EnrolmentAddressKeep(BaseModel):
    session_id: str
    patient_id: uuid.UUID


class AbhaIssuedOut(BaseModel):
    abha_number: str
    abha_address: str | None = None
    name: str | None = None
    gender: str | None = None
    date_of_birth: str | None = None
    linked_patient_id: uuid.UUID | None = None
    linked: bool = True
    session_id: str | None = None
    next_step: str = "complete"
    suggested_addresses: list[str] = []
    #: "@sbx" or "@abdm": NHA's 18-character limit counts it, so the screen
    #: needs the one this server uses to show the rule truthfully.
    address_ending: str | None = None
    has_nha_card: bool = False
    accounts: list[dict[str, str | None]] = []
    #: Only when the person has no chart yet (next_step "register").
    registration: RegistrationOffer | None = None
    #: Deliberately absent: the linking/profile token. It is a credential, it is
    #: stored encrypted server-side, and a browser has no use for it.


# ABDM answers an Aadhaar number that fails UIDAI validation with 422
# ABDM-1204 (live, 7 Oct 2026; workbook CRT_ABHA_104). The desk mistyped it;
# a 502 "declined" sent them to support instead of back to the field.
_AADHAAR_INVALID_CODE = "ABDM-1204"
_NO_ABHA_CODE = "ABDM-1115"

_CLIENT_IDENTITY_CODES = {
    "abdm_identifier_required",
    # ABDM answers a wrong OTP with HTTP 200 and authResult "failed" (live,
    # 7 Oct 2026). That is the desk's to correct, not a gateway outage.
    "abdm_auth_failed",
    "enrolment_consent_required",
    "enrolment_consent_refused",
    "enrolment_consent_mismatch",
    "enrolment_consent_language_unavailable",
    "enrolment_stage_invalid",
    "abha_address_invalid",
    "abha_address_none",
    "abdm_account_selection_required",
    "abdm_no_address_suggestions",
    "abha_account_not_in_selection",
    "abdm_demographic_not_enabled",
    "abha_not_found_for_mobile",
    "abha_not_found_for_aadhaar",
}


async def _declaration_for(
    db: AsyncSession,
    actor: CurrentDbUser,
    patient: Patient,
    language: str = "en",
    method: str = "aadhaar",
) -> dict:
    """NHA's ABHA consent as this desk must show it for this patient."""
    facility = await db.get(Facility, actor.facility_id)
    staff = await db.get(User, actor.id)
    try:
        return declaration(
            ownership=facility.ownership if facility else None,
            health_worker=staff.full_name if staff else "",
            beneficiary=patient.full_name or "",
            language=language.strip().lower(),
            method=method,
        )
    except DeclarationRefused as exc:
        raise _declaration_refused(exc) from None


def _declaration_refused(exc: DeclarationRefused) -> HTTPException:
    # Ownership is facility setup, not something the desk can correct.
    status = 409 if exc.code == "facility_ownership_unset" else 400
    return HTTPException(status, {"code": exc.code, "message": exc.message})


def _identity_error(exc: identity_service.AbdmIdentityError) -> HTTPException:
    # Identifier-shape and desk-correctable refusals are the caller's to fix;
    # everything else is the gateway conversation going wrong.
    status = 400 if exc.code in _CLIENT_IDENTITY_CODES else 502
    return HTTPException(status, {"code": exc.code, "message": exc.message})


_RESEND_REFUSALS = (otp_session.OtpResendTooSoon, otp_session.OtpResendExhausted)


def _resend_refused(
    exc: otp_session.OtpResendTooSoon | otp_session.OtpResendExhausted,
) -> HTTPException:
    """One answer for every OTP leg: too soon, or no more for the next 30 minutes."""
    too_soon = isinstance(exc, otp_session.OtpResendTooSoon)
    return HTTPException(
        429,
        {
            "code": "otp_resend_too_soon" if too_soon else "otp_resend_exhausted",
            "message": f"Wait {exc.retry_after_seconds} seconds before requesting another OTP"
            if too_soon
            else otp_session.RESEND_LIMIT_MESSAGE,
            "retry_after_seconds": exc.retry_after_seconds,
        },
        headers={"Retry-After": str(exc.retry_after_seconds)},
    )


def _otp_rejected(exc: AbdmRejected, leg: str) -> HTTPException:
    """A gateway 4xx on the verify leg is a correctable refusal (wrong, expired
    or over-tried OTP; workbook VRFY_ABHA_304/402), not a gateway outage. The
    session stays alive so the desk can retry or request a fresh OTP. Status
    only is logged: the body can echo the OTP or identifier just sent."""
    log.warning("ABDM declined a %s verification (%s)", leg, exc.status_code)
    if isinstance(exc.detail, dict) and "mobile" in exc.detail:
        # byAadhaar refuses the communication mobile under its own key, not
        # the OTP (live, 6 Oct 2026). Calling that a wrong OTP sends the desk
        # to re-type a code that was right.
        return HTTPException(
            400,
            {
                "code": "abha_mobile_rejected",
                "message": "ABDM did not accept the mobile number for this ABHA.",
            },
        )
    return HTTPException(
        400,
        {
            "code": "otp_rejected",
            "message": "ABDM did not accept this OTP. It may be wrong, expired or "
            "over the attempt limit. Check the code and try again, or request a new OTP.",
        },
    )


def _login_hint(payload: AbhaLoginOtpRequest) -> str:
    """Which identifier a login OTP request carried; exactly one is present."""
    if payload.aadhaar is not None:
        return "aadhaar"
    if payload.mobile is not None:
        return "mobile"
    if payload.abha_address is not None:
        return "abha-address"
    return "abha-number"


def _otp_request_rejected(exc: AbdmRejected, leg: str, *, login_hint: str) -> HTTPException:
    """A refusal to send an OTP. An Aadhaar number ABDM rejects is the desk's
    to correct; anything else stays a gateway decline. Status only is logged:
    the body can echo the identifier just sent."""
    log.warning("ABDM declined %s OTP request (%s)", leg, exc.status_code)
    # Two live shapes for one mistake (7 Oct 2026): 422 ABDM-1204, and a 400
    # keyed by loginId with no code at all.
    aadhaar_refused = _AADHAAR_INVALID_CODE in identity_service.rejection_codes(exc.detail) or (
        login_hint in {"aadhaar", "enrol-aadhaar"}
        and "loginId" in identity_service.rejection_fields(exc.detail)
    )
    # ABDM refuses the OTP request outright, 404 ABDM-1115, when no ABHA stands
    # behind the identifier (live, 7 Oct 2026; VRFY_ABHA_302/403). That is a
    # real answer, not a decline, and no OTP was sent.
    if _NO_ABHA_CODE in identity_service.rejection_codes(exc.detail) or exc.status_code == 404:
        if login_hint == "mobile":
            return HTTPException(
                404,
                {
                    "code": "abha_not_found_for_mobile",
                    "message": "ABHA Number not found. We did not find any ABHA number linked "
                    "to this mobile number. Please use ABHA linked mobile number",
                },
            )
        if login_hint == "aadhaar":
            return HTTPException(
                404,
                {
                    "code": "abha_not_found_for_aadhaar",
                    "message": "NO ABHA user registered with this Aadhaar Number",
                },
            )
    if aadhaar_refused:
        return HTTPException(
            400,
            {
                "code": "aadhaar_invalid",
                "message": "ABDM did not accept this Aadhaar number. "
                "Check the 12 digits and try again.",
            },
        )
    return HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"})


async def _resend(
    payload: OtpResendRequest,
    current_db_user: CurrentDbUser,
    db: AsyncSession,
    purpose: OtpPurpose,
) -> OtpRequestedOut:
    session = await _bound_otp_session(
        db, current_db_user, payload.session_id, purpose,
        unregistered=purpose is OtpPurpose.LOGIN_BY_ABHA,
    )
    if session.patient_id != (str(payload.patient_id) if payload.patient_id else None):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        )
    try:
        result = await identity_service.resend_otp(
            session_id=payload.session_id,
            purpose=purpose,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
            abha_number=_normalise_abha(payload.abha_number) if payload.abha_number else None,
            aadhaar=payload.aadhaar,
            abha_address=payload.abha_address,
            mobile=payload.mobile,
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except _RESEND_REFUSALS as exc:
        raise _resend_refused(exc) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an OTP resend (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


def _unavailable(reason: str) -> HTTPException:
    return HTTPException(503, {"code": "abdm_unavailable", "message": reason})


def _abdm_down(exc: AbdmUnavailable) -> HTTPException:
    """Tell the desk which service is down, not only that one is.

    ABDM answers 504 ABDM-1206 "Aadhaar Gateway is unavailable" when it cannot
    reach UIDAI (live, 6 Oct 2026). That outage stops every Aadhaar OTP while
    mobile and ABHA-address OTPs keep working, so the desk needs to know it was
    Aadhaar and not ABDM as a whole.
    """
    codes = exc.error_codes or ()
    if any(str(code).startswith("ABDM-1206") for code in codes):
        return HTTPException(
            503,
            {"code": "aadhaar_service_unavailable", "message": "ABDM could not reach the Aadhaar service"},
        )
    return _unavailable("ABDM did not respond")


async def _refuse_identity_clash(
    db: AsyncSession, patient: Patient, column, value: str, duplicate_code: str, label: str
) -> None:
    """Refuse an ABHA number or address another chart at this facility holds.

    Both are unique per facility (0095): a second chart here is a duplicate the
    desk resolves. A chart at another facility is no clash at all. Each
    facility is its own HIP, and ABDM links one ABHA to every provider that
    treats the person; whether another facility does is not this desk's to
    learn, and this check never asks.
    """
    clash = (
        await db.execute(
            select(Patient.id).where(
                column == value,
                Patient.id != patient.id,
                Patient.facility_id == patient.facility_id,
            )
        )
    ).first()
    if clash is not None:
        raise HTTPException(
            409,
            {
                "code": duplicate_code,
                "message": f"This {label} is already linked to another patient",
            },
        )


class _WriteFingerprint(BaseModel):
    digest: str


class _SealedReply(BaseModel):
    sealed: str


async def _identity_write[Reply: BaseModel](
    db: AsyncSession,
    key: str,
    endpoint: str,
    payload: BaseModel,
    actor: CurrentDbUser,
    model: type[Reply],
    write: Callable[[], Awaitable[Reply]],
    *,
    ends_session: Callable[[Reply], bool] = lambda _reply: False,
) -> Reply:
    """Run an ABHA write once per Idempotency-Key and answer a repeat with the
    first reply (schema doc 4A.1): after a lost answer the OTP is spent, so the
    same press must not fail or bind twice.

    The receipt keeps neither what was typed nor whose ABHA it was in clear:
    the request is a keyed digest, because an Aadhaar number or an OTP is short
    enough to guess from a plain hash, and the reply is encrypted.
    """

    async def sealed() -> _SealedReply:
        reply = await write()
        return _SealedReply(sealed=base64.b64encode(encrypt_pii(reply.model_dump_json())).decode())

    receipt = await clinical_write(
        db, key, f"POST /abdm/abha{endpoint}",
        _WriteFingerprint(digest=keyed_digest("abha-write", payload.model_dump_json())),
        actor, _SealedReply, sealed, status=200,
    )
    reply = model.model_validate_json(decrypt_pii(base64.b64decode(receipt.sealed)))
    # Consume the OTP session only after the identity and its event are durable.
    # A failed commit must not destroy the patient's successful OTP session.
    if ends_session(reply):
        try:
            await otp_session.finish(payload.session_id)
        except Exception:
            # Redis still expires this session; do not tell the desk a committed
            # identity write failed. Never log the credential or transaction id.
            log.error("ABHA identity committed; OTP session cleanup failed")
    return reply


async def _persist_verified_identity(
    *,
    db: AsyncSession,
    current_db_user: CurrentDbUser,
    session_id: str,
    purpose: OtpPurpose,
    issued: identity_service.AbhaIssued,
) -> uuid.UUID:
    """Bind a successful OTP result without ever exposing its token to a client.
    Flushes only: `_identity_write` commits it together with its receipt."""
    session = await _bound_otp_session(db, current_db_user, session_id, purpose)

    patient_id = uuid.UUID(session.patient_id)
    patient = await _get_patient_or_404(db, patient_id, current_db_user.facility_id)
    await _bind_issued_identity(db, current_db_user, patient, issued)
    return patient.id


async def _bind_issued_identity(
    db: AsyncSession,
    current_db_user: CurrentDbUser,
    patient: Patient,
    issued: identity_service.AbhaIssued,
) -> None:
    """Write an ABDM-verified ABHA onto this chart, refusing a clash. Flushes only."""
    # An ABHA-address login can verify the address without disclosing the full
    # number. Never store an empty or masked number: abha_number is unique, and
    # a placeholder would collide with the next address-only patient.
    normalised = _normalise_abha(issued.abha_number) if issued.abha_number else None
    if normalised is None and not issued.abha_address:
        raise HTTPException(
            502,
            {"code": "abdm_bad_response", "message": "ABDM verified no ABHA number or address"},
        )
    if normalised is not None:
        await _refuse_identity_clash(
            db, patient, Patient.abha_number, normalised, "duplicate_abha", "ABHA number"
        )
    if issued.abha_address:
        await _refuse_identity_clash(
            db,
            patient,
            Patient.abha_address,
            issued.abha_address,
            "duplicate_abha_address",
            "ABHA address",
        )

    key_version = current_aes_key_version()
    if normalised is not None:
        patient.abha_number = normalised
    if issued.abha_address:
        patient.abha_address = issued.abha_address
    # Enrolment/login X-token is a profile credential, not a HIP linking token.
    if issued.linking_token:
        patient.abha_profile_token_encrypted = encrypt_pii(
            issued.linking_token, key_version=key_version
        )
        patient.abha_profile_token_key_version = key_version
        patient.abha_profile_token_kind = issued.token_kind
    patient.abha_linked_at = datetime.now(UTC)
    patient.identity_status = "verified"
    patient.updated_by = current_db_user.id
    await db.flush()
    await enqueue(
        db,
        aggregate_type="patient",
        aggregate_id=str(patient.id),
        event_type="abha_linked",
        payload={"abha_number": normalised},
        sensitivity="important",
        facility_id=patient.facility_id,
    )


async def _bound_otp_session(
    db: AsyncSession,
    actor: CurrentDbUser,
    session_id: str,
    purpose: OtpPurpose,
    *,
    unregistered: bool = False,
) -> otp_session.OtpSession:
    """The caller's own session, with its patient locked. `unregistered` also
    admits a session opened before the person had a chart."""
    refusal = HTTPException(
        404,
        {
            "code": "otp_session_not_found",
            "message": "This OTP session has expired or does not exist",
        },
    )
    try:
        session = await otp_session.load(
            session_id, facility_id=str(actor.facility_id), purpose=purpose
        )
    except (OtpSessionNotFound, OtpSessionMismatch) as exc:
        raise refusal from exc
    if session.started_by != str(actor.id):
        raise refusal
    if not session.patient_id:
        if unregistered:
            return session
        raise refusal
    try:
        patient_id = uuid.UUID(session.patient_id)
    except ValueError as exc:
        raise refusal from exc
    patient = (
        await db.execute(
            select(Patient)
            .where(
                Patient.id == patient_id,
                Patient.facility_id == actor.facility_id,
                Patient.deleted_at.is_(None),
                Patient.merged_into_patient_id.is_(None),
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if patient is None:
        raise refusal
    return session


@router.post(
    "/enrol/aadhaar/request-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_request_otp(
    payload: AadhaarOtpRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    """Send an OTP to the mobile registered against this Aadhaar.

    The Aadhaar number is encrypted in this call and referenced nowhere after
    it — not in the OTP session, not in an audit row, not in a log line.
    Consent is required before the gateway is contacted.
    """
    patient = await _get_patient_or_404(db, payload.patient_id, current_db_user.facility_id)
    shown = await _declaration_for(db, current_db_user, patient, payload.consent.language)
    if payload.consent.declaration_sha256 != shown["sha256"]:
        raise HTTPException(
            409,
            {
                "code": "enrolment_declaration_changed",
                "message": "The consent text changed after it was shown; show it again",
            },
        )
    try:
        statements = accept_declaration(shown, payload.consent.statements)
    except DeclarationRefused as exc:
        raise _declaration_refused(exc) from None
    try:
        result = await identity_service.request_aadhaar_otp(
            aadhaar=payload.aadhaar,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
            patient_id=str(payload.patient_id),
            consent=EnrolmentConsent(
                granted=payload.consent.granted,
                code=payload.consent.code,
                version=payload.consent.version,
                language=payload.consent.language,
            ),
        )
    except _RESEND_REFUSALS as exc:
        raise _resend_refused(exc) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        raise _otp_request_rejected(exc, "an enrolment", login_hint="enrol-aadhaar") from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc

    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.CREATE,
        resource_type="abha_enrolment_consent",
        user_id=current_db_user.id,
        patient_id=payload.patient_id,
        new_value={
            "code": payload.consent.code,
            "version": payload.consent.version,
            "language": payload.consent.language,
            "granted": True,
            # What was shown and what was ticked, for the Health Data
            # Management Policy record CRT_ABHA_102 asks for. Names live in
            # the text, which the digest pins; they are not copied here.
            "declaration_version": shown["version"],
            "declaration_sha256": shown["sha256"],
            "ownership": shown["ownership"],
            "statements": statements,
        },
    )
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/enrol/aadhaar/resend-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_resend_otp(
    payload: OtpResendRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    """Fresh enrolment OTP for the same patient and desk attempt (CRT_ABHA_106).

    Cooldown and a resend limit are enforced server-side; the previous session
    is consumed only once ABDM accepted the new request.
    """
    if payload.aadhaar is None:
        raise HTTPException(400, {"code": "abdm_identifier_required", "message": "Enrolment resend requires the Aadhaar number"})
    await _get_patient_or_404(db, payload.patient_id, current_db_user.facility_id)
    return await _resend(payload, current_db_user, db, OtpPurpose.ENROL_BY_AADHAAR)


@router.post(
    "/enrol/aadhaar/verify-otp",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_verify_otp(
    payload: OtpVerifyRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    """Present the OTP and receive a newly created ABHA."""
    return await _identity_write(
        db, idempotency_key, "/enrol/aadhaar/verify-otp", payload, current_db_user, AbhaIssuedOut,
        lambda: _verify_enrolment_otp(payload, current_db_user, db),
    )


async def _verify_enrolment_otp(
    payload: OtpVerifyRequest, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    try:
        # Check ownership BEFORE spending an OTP at the gateway, not only
        # after it has already been consumed by a different staff account.
        await _bound_otp_session(
            db, current_db_user, payload.session_id, OtpPurpose.ENROL_BY_AADHAAR
        )
        if not payload.mobile:
            # byAadhaar requires the communication mobile and refuses a request
            # without it (live, 6 Oct 2026). Refuse here, before the OTP is spent.
            raise HTTPException(
                422,
                {"code": "abha_mobile_required", "message": "Enter the mobile number for this ABHA"},
            )
        issued = await identity_service.enrol_by_aadhaar_otp(
            session_id=payload.session_id,
            otp=payload.otp,
            mobile=payload.mobile,
            facility_id=str(current_db_user.facility_id),
            consume_session=False,
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        # One response for expired, already-spent, wrong-facility and
        # wrong-purpose. Distinguishing them would confirm that someone else's
        # transaction exists, which is the enumeration oracle this codebase
        # avoids with 404-not-403 everywhere else.
        raise HTTPException(
            404,
            {
                "code": "otp_session_not_found",
                "message": "This OTP session has expired or does not exist",
            },
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        raise _otp_rejected(exc, "enrolment") from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc

    linked_patient_id = await _persist_verified_identity(
        db=db,
        current_db_user=current_db_user,
        session_id=payload.session_id,
        purpose=OtpPurpose.ENROL_BY_AADHAAR,
        issued=issued,
    )
    return AbhaIssuedOut(
        abha_number=issued.abha_number,
        abha_address=issued.abha_address,
        name=issued.name,
        gender=issued.gender,
        date_of_birth=issued.date_of_birth,
        linked_patient_id=linked_patient_id,
        session_id=payload.session_id,
        next_step=issued.next_step,
        has_nha_card=bool(issued.linking_token),
    )


class DemographicEnrolRequest(BaseModel):
    """M1 CRT_ABHA_305: the beneficiary's details exactly as on the Aadhaar card."""

    patient_id: uuid.UUID
    #: Twelve digits (CRT_ABHA_304). Encrypted before transmission, never stored.
    aadhaar: str = Field(min_length=12, max_length=12, pattern=r"^\d{12}$")
    name: str = Field(min_length=1, max_length=200)
    date_of_birth: date
    gender: Literal["M", "F", "O"]
    #: Not re-verified by ABHA; the desk takes it from the patient.
    mobile: str = Field(pattern=r"^[6-9]\d{9}$")
    address: str = Field(min_length=1, max_length=500)
    pincode: str = Field(pattern=r"^[1-9]\d{5}$")
    #: LGD codes chosen from GET /lgd/states and /lgd/districts.
    state_code: str = Field(pattern=r"^\d{1,4}$")
    district_code: str = Field(pattern=r"^\d{1,4}$")
    consent: EnrolmentConsentIn


def _lgd_unavailable(exc: Exception) -> HTTPException:
    return HTTPException(409, {"code": "lgd_reference_unavailable", "message": str(exc)})


@router.get("/lgd/states", dependencies=[Depends(require_roles("receptionist", "doctor"))])
async def lgd_states() -> dict:
    """LGD states the desk may choose for demographic ABHA creation."""
    try:
        return {"states": lgd.states()}
    except lgd.LgdUnavailable as exc:
        raise _lgd_unavailable(exc) from None


@router.get("/lgd/districts", dependencies=[Depends(require_roles("receptionist", "doctor"))])
async def lgd_districts(state_code: Annotated[str, Query(pattern=r"^\d{1,4}$")]) -> dict:
    try:
        return {"districts": lgd.districts(state_code)}
    except lgd.LgdUnavailable as exc:
        raise _lgd_unavailable(exc) from None
    except lgd.LgdUnknown:
        raise HTTPException(404, {"code": "lgd_state_unknown", "message": "Unknown LGD state"}) from None


@router.post(
    "/enrol/demographic",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_by_demographics(
    payload: DemographicEnrolRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    """Create (or fetch) an ABHA from Aadhaar demographics and bind it here.

    M1 CRT_ABHA_301-309, mandatory for government. One ABDM call: UIDAI checks
    the details against the Aadhaar number and ABHA returns the new or existing
    number with its default address (Case 1 and Case 3 of CRT_ABHA_305).
    """
    return await _identity_write(
        db, idempotency_key, "/enrol/demographic", payload, current_db_user, AbhaIssuedOut,
        lambda: _enrol_by_demographics(payload, current_db_user, db),
    )


async def _enrol_by_demographics(
    payload: DemographicEnrolRequest, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    patient = await _get_patient_or_404(db, payload.patient_id, current_db_user.facility_id)
    shown = await _declaration_for(db, current_db_user, patient, payload.consent.language)
    if payload.consent.declaration_sha256 != shown["sha256"]:
        raise HTTPException(
            409,
            {
                "code": "enrolment_declaration_changed",
                "message": "The consent text changed after it was shown; show it again",
            },
        )
    try:
        statements = accept_declaration(shown, payload.consent.statements)
    except DeclarationRefused as exc:
        raise _declaration_refused(exc) from None
    try:
        lgd.require(payload.state_code, payload.district_code)
    except lgd.LgdUnavailable as exc:
        raise _lgd_unavailable(exc) from None
    except lgd.LgdUnknown as exc:
        raise HTTPException(400, {"code": "lgd_code_unknown", "message": str(exc)}) from None
    try:
        issued = await identity_service.enrol_by_demographics(
            aadhaar=payload.aadhaar,
            name=payload.name.strip(),
            date_of_birth=payload.date_of_birth,
            gender=payload.gender,
            mobile=payload.mobile,
            address=payload.address.strip(),
            pincode=payload.pincode,
            state_code=payload.state_code,
            district_code=payload.district_code,
            consent=EnrolmentConsent(
                granted=payload.consent.granted,
                code=payload.consent.code,
                version=payload.consent.version,
                language=payload.consent.language,
            ),
        )
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        # Status only: the body can echo what was just sent.
        log.warning("ABDM declined a demographic enrolment (%s)", exc.status_code)
        if exc.status_code in {401, 403}:
            raise HTTPException(
                502,
                {
                    "code": "abdm_demographic_not_permitted",
                    "message": "ABDM refused demographic creation for this client",
                },
            ) from exc
        # CRT_ABHA_305: details that do not match Aadhaar create nothing.
        raise HTTPException(
            400,
            {
                "code": "abha_demographics_rejected",
                "message": "ABDM did not accept these details for this Aadhaar number. "
                "Check name, date of birth and gender against the Aadhaar card.",
            },
        ) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc

    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.CREATE,
        resource_type="abha_enrolment_consent",
        user_id=current_db_user.id,
        patient_id=patient.id,
        new_value={
            "code": payload.consent.code,
            "version": payload.consent.version,
            "language": payload.consent.language,
            "granted": True,
            "method": "aadhaar_demographic",
            "declaration_version": shown["version"],
            "declaration_sha256": shown["sha256"],
            "ownership": shown["ownership"],
            "statements": statements,
        },
    )
    await _bind_issued_identity(db, current_db_user, patient, issued)
    return AbhaIssuedOut(
        abha_number=issued.abha_number,
        abha_address=issued.abha_address,
        name=issued.name,
        gender=issued.gender,
        date_of_birth=issued.date_of_birth,
        linked_patient_id=patient.id,
        has_nha_card=bool(issued.linking_token),
    )


@router.get("/captcha", dependencies=[Depends(require_roles("receptionist", "doctor"))])
async def new_captcha() -> JSONResponse:
    """A fresh challenge for the mobile ABHA lookup. Never cached."""
    captcha_id, png = await captcha.issue()
    return JSONResponse(
        {"captcha_id": captcha_id, "image": "data:image/png;base64," + base64.b64encode(png).decode()},
        headers={"Cache-Control": "no-store"},
    )


# ------------------------------------------------ driving-licence enrolment
#
# M1 CRT_ABHA_401-411. Mobile OTP with the dl-flow scope, then the licence
# details and both photos. ABDM answers with an enrolment number in PROVISIONAL
# state: NHA issues the ABHA only after a participating facility verifies the
# licence against the person, so nothing here is bound to the chart. Once the
# ABHA exists, the desk verifies it like any other existing ABHA.

#: ABDM refuses a licence photo of 150 KB or more (live, 3 Oct 2026: "Please
#: upload a document of size less than 150KB"). The desk shrinks camera photos
#: under 140 KB first; this refuses anything ABDM would, before it is sent.
_PHOTO_MAX_BYTES = 150_000
_PHOTO_MAX_CHARS = 64 + (_PHOTO_MAX_BYTES * 4) // 3 + 4
_PHOTO_SIGNATURES = (b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n")


def _licence_photo(value: str) -> str:
    """Plain base64 of a JPEG or PNG within the size limit; never stored."""
    encoded = value.split(",", 1)[1] if value.startswith("data:") else value
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise ValueError("the licence photo must be base64") from exc
    if not decoded.startswith(_PHOTO_SIGNATURES):
        raise ValueError("the licence photo must be a JPEG or PNG image")
    if len(decoded) >= _PHOTO_MAX_BYTES:
        raise ValueError("the licence photo must be under 150 KB, ABDM's limit")
    return encoded


class DrivingLicenceOtpRequest(BaseModel):
    patient_id: uuid.UUID
    #: The communication mobile (CRT_ABHA_403). Encrypted, never stored.
    mobile: str = Field(pattern=r"^[6-9]\d{9}$")
    consent: EnrolmentConsentIn


class DrivingLicenceOtpResend(BaseModel):
    session_id: str
    patient_id: uuid.UUID
    mobile: str = Field(pattern=r"^[6-9]\d{9}$")


class DrivingLicenceOtpVerify(BaseModel):
    session_id: str
    patient_id: uuid.UUID
    otp: str = Field(pattern=r"^\d{6}$")


class DrivingLicenceEnrolRequest(BaseModel):
    """CRT_ABHA_405/406: the licence as printed, and both sides photographed."""

    session_id: str
    patient_id: uuid.UUID
    #: NHA's driving-licence pattern: letters/digits with at most one - or space.
    licence_number: str = Field(
        min_length=5, max_length=20, pattern=r"^[A-Za-z0-9]+[- ]?[A-Za-z0-9]+$"
    )
    first_name: str = Field(min_length=1, max_length=100)
    middle_name: str = Field(default="", max_length=100)
    last_name: str = Field(default="", max_length=100)
    date_of_birth: date
    gender: Literal["M", "F", "O"]
    address: str = Field(min_length=1, max_length=500)
    pincode: str = Field(pattern=r"^[1-9]\d{5}$")
    state_code: str = Field(pattern=r"^\d{1,4}$")
    district_code: str = Field(pattern=r"^\d{1,4}$")
    front_photo: str = Field(max_length=_PHOTO_MAX_CHARS)
    back_photo: str = Field(max_length=_PHOTO_MAX_CHARS)
    #: CRT_ABHA_407: the operator compared the licence, its photo and these
    #: details with the person at the desk. A rejected licence is never sent.
    operator_verified: Literal[True]

    @field_validator("front_photo", "back_photo")
    @classmethod
    def _photo(cls, value: str) -> str:
        return _licence_photo(value)


class DrivingLicenceEnrolmentOut(BaseModel):
    enrolment_number: str
    enrolment_state: str | None = None
    abha_address: str | None = None
    is_new: bool | None = None
    #: Always false: a provisional enrolment is not written to the chart.
    linked: bool = False


def _licence_flow_refusal(exc: Exception) -> HTTPException:
    """The refusals every driving-licence leg shares."""
    # Every outcome other than success is logged: a 502 and a 503 on the live
    # enrolment (3 Oct 2026) left no trace of which refusal they were.
    detail = exc.code if isinstance(exc, identity_service.AbdmIdentityError) else None
    log.warning(
        "Driving-licence leg refused (%s%s)",
        safe_failure_summary(exc), f":{detail}" if detail else "",
    )
    if isinstance(exc, OtpSessionNotFound | OtpSessionMismatch):
        return HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        )
    if isinstance(exc, _RESEND_REFUSALS):
        return _resend_refused(exc)
    if isinstance(exc, AbdmNotConfigured):
        return _unavailable("ABDM credentials are not configured on this server")
    if isinstance(exc, AbdmPublicKeyMissing):
        return _unavailable("ABDM public certificate is not configured on this server")
    if isinstance(exc, AbdmUnavailable):
        return _abdm_down(exc)
    if isinstance(exc, identity_service.AbdmIdentityError):
        return _identity_error(exc)
    raise exc


_LICENCE_FLOW_ERRORS = (
    OtpSessionNotFound,
    OtpSessionMismatch,
    *_RESEND_REFUSALS,
    AbdmNotConfigured,
    AbdmPublicKeyMissing,
    AbdmUnavailable,
    identity_service.AbdmIdentityError,
)


async def _licence_session(
    db: AsyncSession, actor: CurrentDbUser, session_id: str, patient_id: uuid.UUID
) -> otp_session.OtpSession:
    session = await _bound_otp_session(db, actor, session_id, OtpPurpose.ENROL_BY_DOCUMENT)
    if session.patient_id != str(patient_id):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        )
    return session


@router.post(
    "/enrol/driving-licence/request-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_licence_request_otp(
    payload: DrivingLicenceOtpRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    """CRT_ABHA_402-404: consent for a non-Aadhaar ABHA, then the mobile OTP."""
    patient = await _get_patient_or_404(db, payload.patient_id, current_db_user.facility_id)
    shown = await _declaration_for(
        db, current_db_user, patient, payload.consent.language, "document"
    )
    if payload.consent.declaration_sha256 != shown["sha256"]:
        raise HTTPException(
            409,
            {
                "code": "enrolment_declaration_changed",
                "message": "The consent text changed after it was shown; show it again",
            },
        )
    try:
        statements = accept_declaration(shown, payload.consent.statements)
    except DeclarationRefused as exc:
        raise _declaration_refused(exc) from None
    try:
        result = await identity_service.request_document_mobile_otp(
            mobile=payload.mobile,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
            patient_id=str(patient.id),
            consent=EnrolmentConsent(
                granted=payload.consent.granted,
                code=payload.consent.code,
                version=payload.consent.version,
                language=payload.consent.language,
            ),
        )
    except _LICENCE_FLOW_ERRORS as exc:
        raise _licence_flow_refusal(exc) from None
    except AbdmRejected as exc:
        # Status only: the body can echo the mobile just sent.
        log.warning("ABDM declined a driving-licence OTP request (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.CREATE,
        resource_type="abha_enrolment_consent",
        user_id=current_db_user.id,
        patient_id=patient.id,
        new_value={
            "code": payload.consent.code,
            "version": payload.consent.version,
            "language": payload.consent.language,
            "granted": True,
            "method": "driving_licence",
            "declaration_version": shown["version"],
            "declaration_sha256": shown["sha256"],
            "ownership": shown["ownership"],
            "statements": statements,
        },
    )
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/enrol/driving-licence/resend-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_licence_resend_otp(
    payload: DrivingLicenceOtpResend,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    await _licence_session(db, current_db_user, payload.session_id, payload.patient_id)
    try:
        result = await identity_service.resend_document_mobile_otp(
            session_id=payload.session_id,
            mobile=payload.mobile,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
        )
    except _LICENCE_FLOW_ERRORS as exc:
        raise _licence_flow_refusal(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined a driving-licence OTP resend (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/enrol/driving-licence/verify-otp",
    status_code=204,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_licence_verify_otp(
    payload: DrivingLicenceOtpVerify,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> Response:
    """CRT_ABHA_404: a wrong OTP is an error the desk can correct and retry."""
    await _licence_session(db, current_db_user, payload.session_id, payload.patient_id)
    try:
        await identity_service.verify_document_mobile_otp(
            session_id=payload.session_id,
            otp=payload.otp,
            facility_id=str(current_db_user.facility_id),
        )
    except _LICENCE_FLOW_ERRORS as exc:
        raise _licence_flow_refusal(exc) from None
    except AbdmRejected as exc:
        raise _otp_rejected(exc, "driving-licence mobile") from exc
    return Response(status_code=204)


@router.post(
    "/enrol/driving-licence",
    response_model=DrivingLicenceEnrolmentOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_by_driving_licence(
    payload: DrivingLicenceEnrolRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> DrivingLicenceEnrolmentOut:
    """CRT_ABHA_405-408: submit the checked licence; show the enrolment number."""
    return await _identity_write(
        db, idempotency_key, "/enrol/driving-licence", payload, current_db_user, DrivingLicenceEnrolmentOut,
        lambda: _enrol_by_driving_licence(payload, current_db_user, db),
    )


async def _enrol_by_driving_licence(
    payload: DrivingLicenceEnrolRequest, current_db_user: CurrentDbUser, db: AsyncSession
) -> DrivingLicenceEnrolmentOut:
    await _licence_session(db, current_db_user, payload.session_id, payload.patient_id)
    try:
        state, district = lgd.require(payload.state_code, payload.district_code)
    except lgd.LgdUnavailable as exc:
        raise _lgd_unavailable(exc) from None
    except lgd.LgdUnknown as exc:
        raise HTTPException(400, {"code": "lgd_code_unknown", "message": str(exc)}) from None
    try:
        enrolled = await identity_service.enrol_by_driving_licence(
            session_id=payload.session_id,
            facility_id=str(current_db_user.facility_id),
            licence_number=payload.licence_number.strip(),
            first_name=payload.first_name.strip(),
            middle_name=payload.middle_name.strip(),
            last_name=payload.last_name.strip(),
            date_of_birth=payload.date_of_birth,
            gender=payload.gender,
            front_photo=payload.front_photo,
            back_photo=payload.back_photo,
            address=payload.address.strip(),
            state=state,
            district=district,
            pincode=payload.pincode,
        )
    except _LICENCE_FLOW_ERRORS as exc:
        raise _licence_flow_refusal(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined a driving-licence enrolment (%s)", exc.status_code)
        if exc.status_code == 422:
            # ABDM-1203: the details do not match the licence (Sarathi).
            raise HTTPException(
                400,
                {
                    "code": "abha_licence_rejected",
                    "message": "ABDM did not match these details to the driving licence. "
                    "Check the number, name, date of birth and gender as printed on it.",
                },
            ) from exc
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.CREATE,
        resource_type="abha_document_enrolment",
        user_id=current_db_user.id,
        patient_id=payload.patient_id,
        new_value={
            "document_type": "DRIVING_LICENCE",
            "enrolment_number": enrolled.enrolment_number,
            "enrolment_state": enrolled.enrolment_state,
            "is_new": enrolled.is_new,
            "operator_verified": True,
        },
    )
    return DrivingLicenceEnrolmentOut(
        enrolment_number=enrolled.enrolment_number,
        enrolment_state=enrolled.enrolment_state,
        abha_address=enrolled.abha_address,
        is_new=enrolled.is_new,
    )


@router.get(
    "/enrol/consent",
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_consent_copy(
    patient_id: Annotated[uuid.UUID, Query()],
    current_db_user: CurrentDbUser,
    db: DbSession,
    language: Annotated[str, Query(pattern=r"^(en|hi)$")] = "en",
    method: Annotated[str, Query(pattern=r"^(aadhaar|document)$")] = "aadhaar",
) -> dict:
    """NHA's published ABHA consent for this patient, as the desk must show it.

    Carries the patient's and the signed-in staff member's names, so it is
    scoped like any patient read: another facility's patient is a 404.
    """
    patient = await _get_patient_or_404(db, patient_id, current_db_user.facility_id)
    return consent_metadata(
        await _declaration_for(db, current_db_user, patient, language, method)
    )


async def _enrolment_continuation_session(
    db: AsyncSession, actor: CurrentDbUser, session_id: str, patient_id: uuid.UUID
) -> otp_session.OtpSession:
    session = await _bound_otp_session(db, actor, session_id, OtpPurpose.ENROL_BY_AADHAAR)
    if session.patient_id != str(patient_id):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        )
    return session


@router.post(
    "/enrol/mobile/request-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_mobile_request_otp(
    payload: EnrolmentMobileOtpRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    """Communication-mobile OTP in the same enrolment transaction (CRT_ABHA_108)."""
    await _enrolment_continuation_session(
        db, current_db_user, payload.session_id, payload.patient_id
    )
    try:
        result = await identity_service.request_enrolment_mobile_otp(
            session_id=payload.session_id,
            mobile=payload.mobile,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except _RESEND_REFUSALS as exc:
        raise _resend_refused(exc) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an enrolment mobile OTP request (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/enrol/mobile/resend-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_mobile_resend_otp(
    payload: EnrolmentMobileOtpRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    await _enrolment_continuation_session(
        db, current_db_user, payload.session_id, payload.patient_id
    )
    try:
        result = await identity_service.request_enrolment_mobile_otp(
            session_id=payload.session_id,
            mobile=payload.mobile,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
            resend=True,
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except _RESEND_REFUSALS as exc:
        raise _resend_refused(exc) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an enrolment mobile OTP resend (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/enrol/mobile/verify-otp",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_mobile_verify_otp(
    payload: OtpVerifyRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    return await _identity_write(
        db, idempotency_key, "/enrol/mobile/verify-otp", payload, current_db_user, AbhaIssuedOut,
        lambda: _verify_enrolment_mobile(payload, current_db_user, db),
    )


async def _verify_enrolment_mobile(
    payload: OtpVerifyRequest, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    session = await _bound_otp_session(
        db, current_db_user, payload.session_id, OtpPurpose.ENROL_BY_AADHAAR
    )
    patient = await _get_patient_or_404(
        db, uuid.UUID(session.patient_id), current_db_user.facility_id
    )
    try:
        await identity_service.verify_enrolment_mobile_otp(
            session_id=payload.session_id,
            otp=payload.otp,
            facility_id=str(current_db_user.facility_id),
        )
        try:
            suggestions = await identity_service.list_enrolment_address_suggestions(
                session_id=payload.session_id,
                facility_id=str(current_db_user.facility_id),
            )
        except (AbdmRejected, identity_service.AbdmIdentityError, AbdmUnavailable):
            # Mobile OTP already succeeded. Leave the session on address
            # selection so the desk can reload suggestions without another OTP.
            suggestions = ()
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        raise _otp_rejected(exc, "enrolment mobile") from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    if not patient.abha_number:
        raise HTTPException(409, {"code": "no_abha_linked", "message": "Patient has no ABHA number linked"})
    return AbhaIssuedOut(
        abha_number=patient.abha_number,
        abha_address=patient.abha_address,
        linked_patient_id=patient.id,
        session_id=payload.session_id,
        next_step="address_select",
        suggested_addresses=list(suggestions),
        address_ending=f"@{get_settings().abdm_x_cm_id}",
        has_nha_card=patient.abha_profile_token_encrypted is not None,
    )


@router.get(
    "/enrol/address-suggestions",
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_address_suggestions(
    current_db_user: CurrentDbUser,
    db: DbSession,
    session_id: Annotated[str, Query(min_length=8)],
    patient_id: Annotated[uuid.UUID, Query()],
) -> dict:
    await _enrolment_continuation_session(db, current_db_user, session_id, patient_id)
    try:
        suggestions = await identity_service.list_enrolment_address_suggestions(
            session_id=session_id, facility_id=str(current_db_user.facility_id)
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined ABHA address suggestions (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return {"session_id": session_id, "suggested_addresses": list(suggestions)}


@router.post(
    "/enrol/abha-address",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_submit_abha_address(
    payload: EnrolmentAddressSubmit,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    return await _identity_write(
        db, idempotency_key, "/enrol/abha-address", payload, current_db_user, AbhaIssuedOut,
        lambda: _submit_abha_address(payload, current_db_user, db),
        ends_session=lambda _reply: True,
    )


async def _submit_abha_address(
    payload: EnrolmentAddressSubmit, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    session = await _enrolment_continuation_session(
        db, current_db_user, payload.session_id, payload.patient_id
    )
    patient = await _get_patient_or_404(
        db, uuid.UUID(session.patient_id), current_db_user.facility_id
    )
    try:
        bound = await identity_service.submit_enrolment_abha_address(
            session_id=payload.session_id,
            abha_address=payload.abha_address,
            facility_id=str(current_db_user.facility_id),
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        taken = identity_service.address_already_taken(exc.detail)
        log.warning(
            "ABDM declined an ABHA address submission (%s%s)",
            exc.status_code, ", already exists" if taken else "",
        )
        if taken:
            raise HTTPException(
                409,
                {"code": "abha_address_exists", "message": "ABHA address already exists."},
            ) from exc
        raise HTTPException(
            400,
            {
                "code": "abha_address_refused",
                # NHA documents no "already exists" code and ABDM did not say it
                # in words we know, so it is offered as a possibility, not a fact.
                "message": "ABDM did not accept this ABHA address; it may already exist. "
                "Choose another address or keep the existing one.",
            },
        ) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return await _finish_enrolment_address(db, current_db_user, patient, bound)


@router.post(
    "/enrol/abha-address/keep",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def enrol_keep_abha_address(
    payload: EnrolmentAddressKeep,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    """CRT_ABHA_112 (a): proceed with the address this ABHA already has.

    ABDM gives a new ABHA a default address, so an enrolment can finish without
    choosing one. The chart is not trusted to have caught up: if it holds no
    address, ABDM is asked before anything is written.
    """
    return await _identity_write(
        db, idempotency_key, "/enrol/abha-address/keep", payload, current_db_user, AbhaIssuedOut,
        lambda: _keep_abha_address(payload, current_db_user, db),
        ends_session=lambda _reply: True,
    )


async def _keep_abha_address(
    payload: EnrolmentAddressKeep, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    session = await _enrolment_continuation_session(
        db, current_db_user, payload.session_id, payload.patient_id
    )
    patient = await _get_patient_or_404(
        db, uuid.UUID(session.patient_id), current_db_user.facility_id
    )
    token = patient.abha_profile_token_encrypted
    try:
        bound = await identity_service.keep_existing_abha_address(
            session_id=payload.session_id,
            facility_id=str(current_db_user.facility_id),
            known_address=patient.abha_address,
            profile_token=decrypt_pii(token) if token else None,
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an ABHA profile read (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return await _finish_enrolment_address(db, current_db_user, patient, bound)


async def _finish_enrolment_address(
    db: AsyncSession, current_db_user: CurrentDbUser, patient: Patient, bound: str
) -> AbhaIssuedOut:
    await _refuse_identity_clash(
        db, patient, Patient.abha_address, bound, "duplicate_abha_address", "ABHA address"
    )
    patient.abha_address = bound
    patient.updated_by = current_db_user.id
    await db.flush()
    return AbhaIssuedOut(
        abha_number=patient.abha_number or "",
        abha_address=bound,
        linked_patient_id=patient.id,
        next_step="complete",
        has_nha_card=patient.abha_profile_token_encrypted is not None,
    )


def _profile_token_for(patient: Patient) -> str:
    blob = patient.abha_profile_token_encrypted
    if not blob:
        raise HTTPException(
            409,
            {
                "code": "abha_profile_unavailable",
                "message": "No NHA profile credential is stored for this patient. Enrolment or login must complete again before the NHA ABHA card can be fetched.",
            },
        )
    return decrypt_pii(blob)


@router.get(
    "/patients/{patient_id}/abha-profile",
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def get_nha_abha_profile(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: DbSession,
    response: Response,
) -> dict:
    """Authorized proxy of GET /v3/profile/account. Credentials never leave the server."""
    patient = await _get_patient_or_404(db, patient_id, current_db_user.facility_id)
    token = _profile_token_for(patient)
    try:
        view = await identity_service.fetch_abha_profile(
            profile_token=token, token_kind=patient.abha_profile_token_kind
        )
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an ABHA profile read (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.VIEW,
        resource_type="abha_profile",
        user_id=current_db_user.id,
        patient_id=patient.id,
        resource_id=patient.id,
        new_value={"source": "nha_proxy"},
    )
    # A photo, address and birth date: shown once, not kept by the browser.
    response.headers["Cache-Control"] = "no-store"
    return {
        "abha_number": view.abha_number,
        "abha_address": view.abha_address,
        "name": view.name,
        "gender": view.gender,
        "status": view.status,
        "kyc_verified": view.kyc_verified,
        # CRT_ABHA_113: "along with all profile details". Shown, never stored:
        # ABDM masks some of these, and a masked mobile must not reach the chart.
        "date_of_birth": view.date_of_birth,
        "mobile": view.mobile,
        "address": view.address,
        "district": view.district,
        "state": view.state,
        "pincode": view.pincode,
        "photo": view.photo,
        "card_kind": "nha_abha",
    }


@router.get(
    "/patients/{patient_id}/abha-card",
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def download_nha_abha_card(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> Response:
    """Authorized proxy of GET /v3/profile/account/abha-card. Distinct from the local UHID card."""
    patient = await _get_patient_or_404(db, patient_id, current_db_user.facility_id)
    token = _profile_token_for(patient)
    try:
        card = await identity_service.fetch_abha_card(
            profile_token=token, token_kind=patient.abha_profile_token_kind
        )
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an ABHA card download (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.EXPORT,
        resource_type="abha_card",
        user_id=current_db_user.id,
        patient_id=patient.id,
        resource_id=patient.id,
        new_value={"source": "nha_proxy", "card_kind": "nha_abha"},
    )
    return Response(
        content=card.content,
        media_type=card.media_type,
        headers={
            "Content-Disposition": 'attachment; filename="nha-abha-card"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


async def _require_captcha(captcha_id: str | None, answer: str | None) -> None:
    if not await captcha.check(captcha_id, answer):
        raise HTTPException(
            400,
            {
                "code": "captcha_invalid",
                "message": "The characters did not match the image. Enter the characters from the new image.",
            },
        )


async def _patient_or_registration_desk(
    db: AsyncSession, actor: CurrentDbUser, patient_id: uuid.UUID | None
) -> None:
    """An ABHA is looked up for a chart of this facility, or by the desk that
    registers people. A doctor has no reason to open the profile of someone who
    is not a patient."""
    if patient_id is not None:
        await _get_patient_or_404(db, patient_id, actor.facility_id)
    elif "receptionist" not in actor.roles:
        raise HTTPException(
            403,
            {"code": "patient_required", "message": "Choose the patient before verifying an ABHA"},
        )


async def _offer_registration(
    db: AsyncSession,
    actor: CurrentDbUser,
    issued: identity_service.AbhaIssued,
) -> AbhaIssuedOut:
    """The proved ABHA of someone with no chart yet: what to fill the form with,
    and the charts here that may already be theirs. Nothing is linked."""
    view = None
    if issued.linking_token:
        try:
            view = await identity_service.fetch_abha_profile(
                profile_token=issued.linking_token, token_kind=issued.token_kind
            )
        except (
            AbdmNotConfigured, AbdmUnavailable, AbdmRejected, identity_service.AbdmIdentityError,
        ) as exc:
            # The OTP is spent and did prove this ABHA. The desk types the rest.
            log.warning("ABHA profile read after verification failed (%s)", type(exc).__name__)
    try:
        offer = await registration.offer(
            db, facility_id=actor.facility_id, verified_by=actor.id, issued=issued, view=view
        )
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    await write_audit_log(
        db,
        facility_id=actor.facility_id,
        action=AuditAction.VIEW,
        resource_type="abha_profile",
        user_id=actor.id,
        resource_id=offer.ticket,
        new_value={
            "source": "registration",
            "charts_shown": [str(c.patient_id) for c in (*offer.linked_charts, *offer.returning_charts)],
        },
    )
    return AbhaIssuedOut(
        abha_number=issued.abha_number,
        abha_address=offer.abha_address,
        name=offer.name,
        gender=issued.gender,
        date_of_birth=issued.date_of_birth,
        linked=False,
        next_step="register",
        registration=offer,
    )


@router.post(
    "/login/request-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def login_request_otp(
    payload: AbhaLoginOtpRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    """Send an OTP for an ABHA the patient says they hold — to its linked
    mobile (ABHA number) or through Aadhaar (Aadhaar number)."""
    await _patient_or_registration_desk(db, current_db_user, payload.patient_id)
    # A mobile number finds every ABHA linked to it, so this lookup carries a
    # second check before any OTP is sent (VRFY_ABHA_301). Resends reuse the
    # session this request opened and need no new challenge.
    if payload.mobile is not None:
        await _require_captcha(payload.captcha_id, payload.captcha_answer)
    try:
        result = await identity_service.request_login_otp(
            abha_number=_normalise_abha(payload.abha_number) if payload.abha_number else None,
            aadhaar=payload.aadhaar,
            abha_address=payload.abha_address,
            mobile=payload.mobile,
            address_otp_system="aadhaar" if payload.address_otp == "aadhaar" else "abdm",
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
            patient_id=str(payload.patient_id) if payload.patient_id else None,
        )
    except _RESEND_REFUSALS as exc:
        raise _resend_refused(exc) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        raise _otp_request_rejected(exc, "a login", login_hint=_login_hint(payload)) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc

    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/login/resend-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def login_resend_otp(
    payload: OtpResendRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
) -> OtpRequestedOut:
    """Fresh login OTP for the same patient and desk attempt (VRFY_ABHA_305/405)."""
    await _patient_or_registration_desk(db, current_db_user, payload.patient_id)
    return await _resend(payload, current_db_user, db, OtpPurpose.LOGIN_BY_ABHA)


@router.post(
    "/login/verify-otp",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def login_verify_otp(
    payload: OtpVerifyRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    """The OTP proves the patient holds this ABHA."""
    return await _identity_write(
        db, idempotency_key, "/login/verify-otp", payload, current_db_user, AbhaIssuedOut,
        lambda: _verify_login_otp(payload, current_db_user, db),
        ends_session=lambda reply: reply.next_step != "account_select",
    )


async def _verify_login_otp(
    payload: OtpVerifyRequest, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    try:
        session = await _bound_otp_session(
            db, current_db_user, payload.session_id, OtpPurpose.LOGIN_BY_ABHA, unregistered=True
        )
        issued = await identity_service.verify_login_otp(
            session_id=payload.session_id,
            otp=payload.otp,
            facility_id=str(current_db_user.facility_id),
            consume_session=False,
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {
                "code": "otp_session_not_found",
                "message": "This OTP session has expired or does not exist",
            },
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        raise _otp_rejected(exc, "login") from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc

    if issued.next_step == "account_select":
        return AbhaIssuedOut(
            abha_number="",
            linked=False,
            linked_patient_id=session.patient_id,
            session_id=payload.session_id,
            next_step="account_select",
            accounts=[{"abha_number": number, "name": name} for number, name in issued.account_choices],
        )
    if session.patient_id is None:
        return await _offer_registration(db, current_db_user, issued)

    linked_patient_id = await _persist_verified_identity(
        db=db,
        current_db_user=current_db_user,
        session_id=payload.session_id,
        purpose=OtpPurpose.LOGIN_BY_ABHA,
        issued=issued,
    )
    return AbhaIssuedOut(
        abha_number=issued.abha_number,
        abha_address=issued.abha_address,
        name=issued.name,
        gender=issued.gender,
        date_of_birth=issued.date_of_birth,
        linked_patient_id=linked_patient_id,
        has_nha_card=bool(issued.linking_token),
    )


class LoginAccountSelect(BaseModel):
    session_id: str
    patient_id: uuid.UUID | None = None
    abha_number: str


@router.post(
    "/login/select-account",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def login_select_account(
    payload: LoginAccountSelect,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: RequiredIdempotencyKey,
) -> AbhaIssuedOut:
    """Bind the account the desk selected. A number ABDM did not return is refused."""
    return await _identity_write(
        db, idempotency_key, "/login/select-account", payload, current_db_user, AbhaIssuedOut,
        lambda: _select_login_account(payload, current_db_user, db),
        ends_session=lambda _reply: True,
    )


async def _select_login_account(
    payload: LoginAccountSelect, current_db_user: CurrentDbUser, db: AsyncSession
) -> AbhaIssuedOut:
    session = await _bound_otp_session(
        db, current_db_user, payload.session_id, OtpPurpose.LOGIN_BY_ABHA, unregistered=True
    )
    try:
        issued = await identity_service.select_login_account(
            session_id=payload.session_id,
            abha_number=_normalise_abha(payload.abha_number),
            facility_id=str(current_db_user.facility_id),
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This OTP session has expired or does not exist"},
        ) from None
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an account selection (%s)", exc.status_code)
        raise HTTPException(400, {"code": "abha_account_not_in_selection", "message": "ABDM did not accept this account. Choose another one."}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    if session.patient_id is None:
        return await _offer_registration(db, current_db_user, issued)
    linked_patient_id = await _persist_verified_identity(
        db=db,
        current_db_user=current_db_user,
        session_id=payload.session_id,
        purpose=OtpPurpose.LOGIN_BY_ABHA,
        issued=issued,
    )
    return AbhaIssuedOut(
        abha_number=issued.abha_number,
        abha_address=issued.abha_address,
        name=issued.name,
        linked_patient_id=linked_patient_id,
        has_nha_card=bool(issued.linking_token),
    )
