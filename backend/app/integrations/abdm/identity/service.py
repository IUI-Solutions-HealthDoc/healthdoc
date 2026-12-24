"""ABDM M1 — creating, verifying and authenticating an ABHA.

WHAT M1 IS

Digital patient identity: at registration, a patient either creates an ABHA
(Ayushman Bharat Health Account) from their Aadhaar, or proves they already
hold one. Both are two-legged OTP exchanges — request, then verify — and both
go through `otp_session` so our half of the exchange lives in Redis with a TTL
rather than in Postgres forever.

THE THREE FLOWS

    enrol_by_aadhaar    Aadhaar + OTP -> a NEW ABHA number
    login_by_abha       existing ABHA + OTP -> proof the patient holds it
    enrol continuation  same txn: communication-mobile OTP, suggested address
    (verify_mobile)     OtpPurpose still exists; continuation stays on the
                        enrolment session so the ABDM txn id is not split

WHAT NEVER TOUCHES THE DATABASE

The Aadhaar number. It is encrypted, sent, and dropped. `otp_session` holds no
copy, this module holds no copy, and nothing here writes one. The durable
record is `patients.abha_number` plus the encrypted linking token — the
identity, not the credential that established it.

The OTP is never seen by us at all in the sense that matters: it arrives in a
request, is encrypted, and is forwarded. It is not logged, not stored, and not
returned.

PATHS ARE CONFIGURATION, NOT CONSTANTS

Every gateway path here comes from settings. That is deliberate and the reason
is specific: the previous ABHA call in this repo hardcoded
`/v3/hip/token/on-generate` — a callback ABDM invokes ON a HIP, not an endpoint
a HIP posts to — and because its errors were swallowed, it 401'd silently for
the entire life of the file. **The defaults below are the documented v3 shapes
and have NOT been confirmed against the sandbox.** When one is wrong, the fix
is an environment variable, not a release.
"""

from __future__ import annotations

import base64
import logging
import re
from dataclasses import dataclass
from datetime import UTC, datetime

from app.common.config import get_settings
from app.common.enums import AbhaProfileTokenKind
from app.common.security import keyed_digest
from app.integrations.abdm.client import (
    AbdmRejected,
    AbdmResponse,
    AbdmUnavailable,
    _body_shape,
    get_abdm_client,
    safe_rejection_message,
)

from . import otp_session
from .crypto import encrypt_for_abdm
from .enrolment_consent import (
    APPROVED_CONSENT_LANGUAGES,
    ENROLMENT_CONSENT_CODE,
    ENROLMENT_CONSENT_VERSION,
    EnrolmentConsent,
)
from .formatting import hyphenate_abha
from .otp_session import OtpPurpose, OtpSession

STAGE_ENROL_OTP = "enrol_otp"
STAGE_MOBILE_PENDING = "mobile_pending"
STAGE_MOBILE_OTP = "mobile_otp"
STAGE_ADDRESS_PENDING = "address_pending"
STAGE_PROFILE_CHOICE = "profile_choice"
STAGE_PROFILE_OTP = "profile_otp"

#: NHA's wording (VRFY_ABHA_303), shown as is.
NO_ABHA_ON_MOBILE = (
    "ABHA details not found. We did not find any ABHA number linked to this mobile number. "
    "Please use an ABHA-linked mobile number."
)

log = logging.getLogger("healthdoc.abdm")


class AbdmIdentityError(Exception):
    """A flow could not complete. Carries an operator-facing reason only."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


@dataclass(frozen=True)
class OtpRequested:
    """First leg done. `session_id` is OURS — ABDM's txn id never leaves the server."""

    session_id: str
    #: Masked, as ABDM returns it: enough for the patient to recognise which
    #: phone to check, not enough to be a new disclosure of their number.
    masked_mobile: str | None
    #: Fresh OTP requests still available for this desk attempt.
    resends_remaining: int = otp_session.MAX_RESENDS


#: Login scopes per identifier, from the official M1 v3 collection
#: ("ABHA Verification" → "Verify Via ABHA Number" / "Verify via Aadhaar").
#: The verify leg must quote the same scope as the request leg.
_LOGIN_SCOPES: dict[str, list[str]] = {
    "abha-number": ["abha-login", "mobile-verify"],
    "aadhaar": ["abha-login", "aadhaar-verify"],
    # ABHA address is its own login family (/v3/phr/web/login/abha/*) with its
    # own scope: "ABHA Address Verification via Mobile OTP" in the M1 collection.
    "abha-address": ["abha-address-login", "mobile-verify"],
    "mobile": ["abha-login", "mobile-verify"],
    # "Find ABHA", verify leg. Its request leg adds search-abha (_SEARCH_OTP_SCOPE).
    "index": ["abha-login", "mobile-verify"],
}
_SEARCH_OTP_SCOPE = ["abha-login", "search-abha", "mobile-verify"]
_LOGIN_OTP_SYSTEMS: dict[str, str] = {
    "abha-number": "abdm",
    "aadhaar": "aadhaar",
    "abha-address": "abdm",
    "mobile": "abdm",
}
#: An ABHA address can also be proved with an Aadhaar OTP ("ABHA Address Login,
#: Aadhaar OTP" in the M1 collection, workbook VRFY_ABHA_102): same endpoints,
#: aadhaar-verify scope and the aadhaar OTP system.
ADDRESS_OTP_SYSTEMS = ("abdm", "aadhaar")


def _login_scope(login_hint: str, otp_system: str | None) -> list[str]:
    if login_hint == "abha-address" and otp_system == "aadhaar":
        return ["abha-address-login", "aadhaar-verify"]
    return _LOGIN_SCOPES[login_hint]


@dataclass(frozen=True)
class AbhaIssued:
    #: Empty when an ABHA-address login did not disclose the full number
    #: (ABDM may return it masked). A masked number is never stored.
    abha_number: str
    #: The ABHA address (PHR), e.g. "name@abdm". Distinct from the number.
    abha_address: str | None
    #: Profile/X-token from enrolment or login. This is NOT a HIP linking token.
    #: Stored ENCRYPTED by the caller as a profile credential; never logged and
    #: never returned to a browser; never written to abha_linking_token_*.
    linking_token: str | None
    name: str | None
    gender: str | None
    date_of_birth: str | None
    next_step: str = "complete"
    suggested_addresses: tuple[str, ...] = ()
    #: (ABHA number, display name) when the desk must choose. Never a guess.
    account_choices: tuple[tuple[str, str | None], ...] = ()
    #: Which login family issued `linking_token`; it only opens that family.
    token_kind: str = AbhaProfileTokenKind.ABHA.value


def _txn_id(body: object) -> str:
    """Pull ABDM's transaction id out of a response body.

    ABDM has used `txnId` and `transactionId` across versions and endpoints.
    Accepting both is not sloppiness — it is cheaper than a flow that dies on a
    field rename, and the alternative is picking one and being wrong half the
    time. If neither is present the response is not what we think it is, and
    guessing further would build state on a misread.
    """
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    for key in ("txnId", "transactionId", "txnID"):
        value = body.get(key)
        if isinstance(value, str) and value:
            return value
    raise AbdmIdentityError("abdm_bad_response", "gateway response carried no transaction id")


async def _call(
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    extra_headers: dict[str, str] | None = None,
    parse_json: bool = True,
) -> AbdmResponse:
    """Call the ABHA host, which is NOT the HIECM gateway host.

    Enrolment and login live on abdm_abha_base_url; sessions live on
    abdm_gateway_base_url. Sending an enrolment to the gateway origin produces
    a 404 that reads like a broken account rather than a wrong host.
    """
    settings = get_settings()
    client = get_abdm_client()
    try:
        return await client.request(
            method,
            f"{settings.abdm_abha_base_url.rstrip('/')}{path}",
            json=payload,
            extra_headers=extra_headers,
            parse_json=parse_json,
        )
    except AbdmRejected as exc:
        # Error bodies can echo the identifier or OTP. Retain contracted field
        # names, error-code syntax, the body's shape and ABDM's own message with
        # identifiers scrubbed: a licence refusal (3 Oct 2026) carried no ABDM
        # code at all, so without the message the reason was lost.
        codes, fields = _rejection_metadata(exc.detail)
        log.warning(
            "ABDM identity rejected (status=%s request=%s codes=%s fields=%s shape=%s reason=%s)",
            exc.status_code, exc.request_id, codes, fields,
            _body_shape(exc.detail), _refusal_reason(exc.detail),
        )
        raise
    except AbdmUnavailable as exc:
        # A 5xx or timeout reached the desk as "temporarily unavailable" with
        # nothing logged (live, 6 Oct 2026). Keep status, codes, shape and the
        # scrubbed message so the cause can be told from a sandbox outage.
        log.warning(
            "ABDM identity unavailable (%s %s status=%s stage=%s codes=%s shape=%s reason=%s)",
            method, path, exc.status_code, exc.stage, exc.error_codes, exc.body_shape, exc.safe_message,
        )
        raise


#: Licence-document fields whose ABDM refusal text describes the check, not the
#: person ("Invalid DOB", "...size less than 150KB"). Names, numbers and other
#: identifiers stay out: ABHA error text can echo them.
_LOGGED_FIELD_REFUSALS = frozenset(
    {"Dob", "FrontSidePhoto", "BackSidePhoto", "Gender", "PinCode", "State", "District",
     # byAadhaar refuses the communication mobile under this key (live, 6 Oct 2026).
     "mobile"}
)


def _refusal_reason(detail: object) -> str | None:
    """ABDM's words for a rejected licence field, numbers scrubbed.

    A validation refusal keys each message by the field it rejects
    ({"Dob": "...", "FrontSidePhoto": "...", "timestamp": ...}; live, 3 Oct
    2026). ABDM's general free-text message is never logged; its code is.
    """
    if not isinstance(detail, dict):
        return None
    per_field = [
        f"{key}: {safe_rejection_message({'message': value})}"
        for key, value in sorted(detail.items())
        if key in _LOGGED_FIELD_REFUSALS and isinstance(value, str) and value.strip()
    ]
    return "; ".join(per_field)[:400] or None


async def _post(path: str, payload: dict) -> AbdmResponse:
    return await _call("POST", path, payload)


def rejection_codes(detail: object) -> list[str]:
    """ABDM-NNNN codes in a refusal body, and nothing else from it."""
    return _rejection_metadata(detail)[0]


def rejection_fields(detail: object) -> list[str]:
    """Contracted request field names a refusal body names, never values."""
    return _rejection_metadata(detail)[1]


def _rejection_metadata(detail: object) -> tuple[list[str], list[str]]:
    codes: set[str] = set()
    fields: set[str] = set()
    allowed_fields = {
        "loginId", "loginHint", "scope", "otpSystem", "otpValue", "txnId",
        "abhaAddress", "preferred", "mobile",
    }

    def visit(value: object, depth: int = 0) -> None:
        if depth > 5:
            return
        if isinstance(value, dict):
            for key, child in value.items():
                if key in allowed_fields:
                    fields.add(key)
                # ABDM sends a code bare or with a trailing ": " separator.
                if key == "code" and isinstance(child, str):
                    matched = re.fullmatch(r"(ABDM-\d{4})(?::\s*)?", child)
                    if matched:
                        codes.add(matched.group(1))
                if key in {"field", "property"} and isinstance(child, str) and child in allowed_fields:
                    fields.add(child)
                if isinstance(child, dict | list):
                    visit(child, depth + 1)
        elif isinstance(value, list):
            for child in value[:50]:
                visit(child, depth + 1)

    visit(detail)
    return sorted(codes), sorted(fields)


def _address(profile: dict) -> str | None:
    """Enrolment returns phrAddress[], login returns preferredAbhaAddress.

    A database scalar cannot hold the former. If there are multiple addresses
    with no declared preference, leave it unset; choosing one is not our call.
    """
    preferred = profile.get("preferredAbhaAddress") or profile.get("abhaAddress")
    if isinstance(preferred, str) and preferred.strip():
        return preferred.strip()
    addresses = profile.get("phrAddress")
    if isinstance(addresses, str):
        return addresses.strip() or None
    if isinstance(addresses, list) and len(addresses) == 1 and isinstance(addresses[0], str):
        return addresses[0].strip() or None
    return None


def _name(profile: dict) -> str | None:
    if isinstance(profile.get("name"), str) and profile["name"].strip():
        return profile["name"].strip()
    return " ".join(
        part.strip() for key in ("firstName", "middleName", "lastName")
        if isinstance(part := profile.get(key), str) and part.strip()
    ) or None


def _require_enrolment_consent(consent: EnrolmentConsent | None) -> EnrolmentConsent:
    if consent is None:
        raise AbdmIdentityError(
            "enrolment_consent_required",
            "Enrolment requires an explicit patient consent grant",
        )
    if not consent.granted:
        raise AbdmIdentityError(
            "enrolment_consent_refused",
            "Enrolment cannot continue without the patient's consent",
        )
    if consent.code != ENROLMENT_CONSENT_CODE or consent.version != ENROLMENT_CONSENT_VERSION:
        raise AbdmIdentityError(
            "enrolment_consent_mismatch",
            "Enrolment consent code or version does not match the approved grant",
        )
    language = consent.language.strip().lower()
    if language not in APPROVED_CONSENT_LANGUAGES:
        raise AbdmIdentityError(
            "enrolment_consent_language_unavailable",
            "No approved translation of this consent is available in that language",
        )
    return EnrolmentConsent(
        granted=True,
        code=ENROLMENT_CONSENT_CODE,
        version=ENROLMENT_CONSENT_VERSION,
        language=language,
    )


def _consent_from_session(session: OtpSession) -> dict[str, str]:
    """Wire consent comes from the captured grant, never a hardcoded fallback."""
    if (
        session.consent_code != ENROLMENT_CONSENT_CODE
        or session.consent_version != ENROLMENT_CONSENT_VERSION
        or not session.consent_granted_at
    ):
        raise AbdmIdentityError(
            "enrolment_consent_required",
            "Enrolment requires an explicit patient consent grant",
        )
    return {"code": session.consent_code, "version": session.consent_version}


def _profile_token(body: dict) -> str | None:
    """Enrolment/login X-token. Never treat a refresh token as the profile credential."""
    nested = body.get("tokens")
    if isinstance(nested, dict):
        token = nested.get("token")
        if isinstance(token, str) and token:
            return token
    token = body.get("token")
    return token if isinstance(token, str) and token else None


def _abdm_timestamp() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _require_stage(session: OtpSession, *allowed: str) -> None:
    if session.stage not in allowed:
        raise AbdmIdentityError(
            "enrolment_stage_invalid",
            "This enrolment step is not available for the current session",
        )


def _string_list(value: object) -> tuple[str, ...]:
    if not isinstance(value, list):
        return ()
    return tuple(item.strip() for item in value if isinstance(item, str) and item.strip())


# ------------------------------------------------------- enrol by Aadhaar


async def request_aadhaar_otp(
    *,
    aadhaar: str,
    facility_id: str,
    started_by: str,
    patient_id: str | None = None,
    resends: int = 0,
    consent: EnrolmentConsent | None = None,
    consent_granted_at: str | None = None,
) -> OtpRequested:
    """Leg one of enrolment: ask ABDM to OTP the mobile linked to this Aadhaar.

    `aadhaar` is encrypted here and referenced nowhere afterwards — not in the
    session, not in a log, not in an audit row. The transaction id ABDM returns
    is what stands for this identity from now on. Consent must already have been
    granted at the desk; this call does not invent it.
    """
    granted = _require_enrolment_consent(consent)
    if not resends:
        await otp_session.refuse_if_held(
            facility_id=facility_id, patient_id=patient_id,
            purpose=OtpPurpose.ENROL_BY_AADHAAR, method="aadhaar",
        )
    settings = get_settings()
    body = (
        await _post(
            settings.abdm_path_enrol_request_otp,
            {
                # Always a fresh transaction, including on resend: the official
                # collection has no separate resend call, and quoting an old
                # txnId here is the mobile-verify continuation, not a resend.
                "txnId": "",
                "scope": ["abha-enrol"],
                "loginHint": "aadhaar",
                "otpSystem": "aadhaar",
                "loginId": encrypt_for_abdm(aadhaar),
            },
        )
    ).body

    session = await otp_session.start(
        abdm_txn_id=_txn_id(body),
        purpose=OtpPurpose.ENROL_BY_AADHAAR,
        facility_id=facility_id,
        started_by=started_by,
        patient_id=patient_id,
        login_hint="aadhaar",
        resends=resends,
        consent_code=granted.code,
        consent_version=granted.version,
        consent_language=granted.language,
        consent_granted_at=consent_granted_at or datetime.now(UTC).isoformat(),
        stage=STAGE_ENROL_OTP,
    )
    await otp_session.hold_further_otps(session)
    return OtpRequested(
        session_id=session.session_id,
        masked_mobile=(body.get("message") if isinstance(body, dict) else None),
        resends_remaining=otp_session.MAX_RESENDS - resends,
    )


async def enrol_by_aadhaar_otp(
    *,
    session_id: str,
    otp: str,
    mobile: str | None,
    facility_id: str,
    consume_session: bool = True,
) -> AbhaIssued:
    """Leg two: present the OTP and receive a new ABHA.

    The session is consumed only on success. A mistyped digit leaves it alive so
    the patient can try again inside the same ABDM transaction — ABDM counts
    those attempts and will end the transaction itself.
    """
    session: OtpSession = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    _require_stage(session, STAGE_ENROL_OTP, None)

    payload: dict = {
        "authData": {
            "authMethods": ["otp"],
            "otp": {
                "txnId": session.abdm_txn_id,
                "otpValue": encrypt_for_abdm(otp),
            },
        },
        "consent": _consent_from_session(session),
    }
    if mobile:
        # Unlike loginId/otpValue, byAadhaar's mobile is ten national digits
        # in the supplied M1 contract. TLS still protects the request; never log
        # this payload. The public API validates the mobile format first.
        payload["authData"]["otp"]["mobile"] = mobile

    body = (await _post(get_settings().abdm_path_enrol_by_aadhaar, payload)).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")

    profile = body.get("ABHAProfile") or body.get("abhaProfile") or {}
    abha_number = profile.get("ABHANumber") or profile.get("abhaNumber")
    if not abha_number:
        # Do not invent success. An enrolment with no number is a failure that
        # would otherwise be written to a patient record as a verified identity.
        raise AbdmIdentityError(
            "abdm_no_abha_returned", "enrolment completed without an ABHA number"
        )

    await otp_session.release_hold(session)
    if consume_session:
        await otp_session.finish(session_id)
    else:
        next_txn = body.get("txnId")
        await otp_session.save(otp_session.with_updates(
            session,
            abdm_txn_id=next_txn if isinstance(next_txn, str) and next_txn else session.abdm_txn_id,
            stage=STAGE_MOBILE_PENDING,
        ))
    return AbhaIssued(
        abha_number=abha_number,
        abha_address=_address(profile),
        linking_token=_profile_token(body),
        name=_name(profile),
        gender=profile.get("gender"),
        date_of_birth=profile.get("dob") or profile.get("dateOfBirth"),
        next_step="complete" if consume_session else "mobile_verify",
    )


# ------------------------------------------------- enrol by demographics


def demographic_date(value) -> str:
    """dd-mm-yyyy. NHA's M1 Postman leaves dateOfBirth as a placeholder; this is
    the one place to change if the sandbox refuses the format."""
    return value.strftime("%d-%m-%Y")


async def enrol_by_demographics(
    *,
    aadhaar: str,
    name: str,
    date_of_birth,
    gender: str,
    mobile: str,
    address: str,
    pincode: str,
    state_code: str,
    district_code: str,
    consent: EnrolmentConsent | None,
) -> AbhaIssued:
    """M1 CRT_ABHA_301-309: create or fetch an ABHA from Aadhaar demographics.

    One call, no OTP: UIDAI checks the name, date of birth and gender against
    the Aadhaar number, and ABHA returns the new or existing number with its
    default address and a profile token (M1 Postman, "DemoAuth API"). The
    mobile is not re-verified by ABHA; the desk takes it from the patient.
    `aadhaar` is encrypted here and referenced nowhere afterwards.
    """
    granted = _require_enrolment_consent(consent)
    benefit = get_settings().abdm_benefit_name
    if not benefit or not benefit.strip():
        raise AbdmIdentityError(
            "abdm_demographic_not_enabled",
            "Demographic ABHA creation needs NHA's HidIntegratedProgram role and benefit name",
        )
    response = await _call(
        "POST",
        get_settings().abdm_path_enrol_by_aadhaar,
        {
            "authData": {
                "authMethods": ["demo_auth"],
                "demo_auth": {
                    "aadhaarNumber": encrypt_for_abdm(aadhaar),
                    "districtCode": district_code,
                    "stateCode": state_code,
                    "dateOfBirth": demographic_date(date_of_birth),
                    "gender": gender,
                    "name": name,
                    "mobile": mobile,
                    "address": address,
                    "pincode": pincode,
                },
            },
            "consent": {"code": granted.code, "version": granted.version},
        },
        extra_headers={"Benefit-Name": benefit.strip()},
    )
    body = response.body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    abha_number = body.get("healthIdNumber") or body.get("ABHANumber")
    if not isinstance(abha_number, str) or not abha_number.strip():
        raise AbdmIdentityError(
            "abdm_no_abha_returned", "demographic enrolment completed without an ABHA number"
        )
    address_value = body.get("healthId") or body.get("preferredAbhaAddress")
    year, month, day = (body.get(k) for k in ("yearOfBirth", "monthOfBirth", "dayOfBirth"))
    born = (
        f"{int(day):02d}-{int(month):02d}-{year}"
        if all(isinstance(part, str) and part.isdigit() for part in (year, month, day))
        else None
    )
    return AbhaIssued(
        abha_number=abha_number.strip(),
        abha_address=address_value.strip() if isinstance(address_value, str) and address_value.strip() else None,
        linking_token=_profile_token(body),
        name=_name(body),
        gender=body.get("gender"),
        date_of_birth=born,
    )


# --------------------------------------------- enrol by driving licence

STAGE_DOCUMENT_OTP = "document_otp"
STAGE_DOCUMENT_DETAILS = "document_details"
#: NHA's M1 Postman "ABHA Enrolment via DL": both OTP legs carry dl-flow.
_DOCUMENT_SCOPE = ["abha-enrol", "mobile-verify", "dl-flow"]


@dataclass(frozen=True)
class DocumentEnrolment:
    """What a driving-licence enrolment returns: an enrolment number, not an ABHA.

    NHA issues the ABHA number only after a participating facility verifies the
    licence against the person (sandbox docs, "Using Driving License"), so this
    is never written to a chart as a verified identity.
    """

    enrolment_number: str
    enrolment_state: str | None
    abha_address: str | None
    is_new: bool | None


async def _document_session(session_id: str, facility_id: str) -> OtpSession:
    return await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_DOCUMENT
    )


async def _send_document_otp(mobile: str) -> tuple[str, str | None]:
    body = (
        await _post(
            get_settings().abdm_path_enrol_request_otp,
            {
                "scope": _DOCUMENT_SCOPE,
                "loginHint": "mobile",
                "loginId": encrypt_for_abdm(mobile),
                "otpSystem": "abdm",
            },
        )
    ).body
    return _txn_id(body), (body.get("message") if isinstance(body, dict) else None)


async def request_document_mobile_otp(
    *,
    mobile: str,
    facility_id: str,
    started_by: str,
    patient_id: str,
    consent: EnrolmentConsent | None,
) -> OtpRequested:
    """CRT_ABHA_403/404: OTP the communication mobile for a licence enrolment.

    Consent must already be granted; the mobile is encrypted here and stored
    nowhere. The session remembers the grant so the enrolment leg quotes it.
    """
    granted = _require_enrolment_consent(consent)
    await otp_session.refuse_if_held(
        facility_id=facility_id, patient_id=patient_id,
        purpose=OtpPurpose.ENROL_BY_DOCUMENT, method="mobile",
    )
    txn_id, message = await _send_document_otp(mobile)
    session = await otp_session.start(
        abdm_txn_id=txn_id,
        purpose=OtpPurpose.ENROL_BY_DOCUMENT,
        facility_id=facility_id,
        started_by=started_by,
        patient_id=patient_id,
        login_hint="mobile",
        consent_code=granted.code,
        consent_version=granted.version,
        consent_language=granted.language,
        consent_granted_at=datetime.now(UTC).isoformat(),
        stage=STAGE_DOCUMENT_OTP,
    )
    return OtpRequested(
        session_id=session.session_id,
        masked_mobile=message,
        resends_remaining=otp_session.MAX_RESENDS,
    )


async def resend_document_mobile_otp(
    *, session_id: str, mobile: str, facility_id: str, started_by: str
) -> OtpRequested:
    """A fresh OTP for the same desk attempt, inside the resend limits."""
    session = await _document_session(session_id, facility_id)
    if session.started_by != str(started_by):
        raise otp_session.OtpSessionMismatch
    _require_stage(session, STAGE_DOCUMENT_OTP)
    session.resend_allowed()
    txn_id, message = await _send_document_otp(mobile)
    resends = session.resends + 1
    resent = otp_session.with_updates(
        session, abdm_txn_id=txn_id, resends=resends, created_at=datetime.now(UTC).isoformat()
    )
    await otp_session.save(resent)
    await otp_session.hold_further_otps(resent)
    return OtpRequested(
        session_id=session.session_id,
        masked_mobile=message,
        resends_remaining=otp_session.MAX_RESENDS - resends,
    )


async def verify_document_mobile_otp(*, session_id: str, otp: str, facility_id: str) -> None:
    """Verify the mobile OTP; the session then waits for the licence details."""
    session = await _document_session(session_id, facility_id)
    _require_stage(session, STAGE_DOCUMENT_OTP)
    body = (
        await _post(
            get_settings().abdm_path_enrol_auth_by_abdm,
            {
                "scope": _DOCUMENT_SCOPE,
                "authData": {
                    "authMethods": ["otp"],
                    "otp": {
                        "timeStamp": _abdm_timestamp(),
                        "txnId": session.abdm_txn_id,
                        "otpValue": encrypt_for_abdm(otp),
                    },
                },
            },
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    if body.get("authResult") not in (None, "success"):
        raise AbdmIdentityError("abdm_auth_failed", "ABDM did not verify this OTP")
    next_txn = body.get("txnId")
    await otp_session.release_hold(session)
    await otp_session.save(otp_session.with_updates(
        session,
        abdm_txn_id=next_txn if isinstance(next_txn, str) and next_txn else session.abdm_txn_id,
        stage=STAGE_DOCUMENT_DETAILS,
    ))


async def enrol_by_driving_licence(
    *,
    session_id: str,
    facility_id: str,
    licence_number: str,
    first_name: str,
    middle_name: str,
    last_name: str,
    date_of_birth,
    gender: str,
    front_photo: str,
    back_photo: str,
    address: str,
    state: str,
    district: str,
    pincode: str,
) -> DocumentEnrolment:
    """CRT_ABHA_405/406: submit the licence and its photos for an enrolment number.

    The photos are base64 and travel to ABDM only; nothing here keeps them.
    State and district go as names: NHA's Postman leaves them as placeholders
    and the swagger's examples are names ("Delhi", "Pune").
    """
    session = await _document_session(session_id, facility_id)
    _require_stage(session, STAGE_DOCUMENT_DETAILS)
    body = (
        await _post(
            get_settings().abdm_path_enrol_by_document,
            {
                "txnId": session.abdm_txn_id,
                "documentType": "DRIVING_LICENCE",
                "documentId": licence_number,
                "firstName": first_name,
                "middleName": middle_name,
                "lastName": last_name,
                # yyyy-mm-dd: ABDM answered "Invalid DOB" to dd-mm-yyyy here
                # (live, 3 Oct 2026); NHA's M1 document shows 1996-07-15.
                "dob": date_of_birth.isoformat(),
                "gender": gender,
                "frontSidePhoto": front_photo,
                "backSidePhoto": back_photo,
                "address": address,
                "state": state,
                "district": district,
                "pinCode": pincode,
                "consent": _consent_from_session(session),
            },
        )
    ).body
    profile = body.get("enrolProfile") if isinstance(body, dict) else None
    number = profile.get("enrolmentNumber") if isinstance(profile, dict) else None
    if not isinstance(number, str) or not number.strip():
        # Field names only: the reply carries the person's identity.
        log.warning("ABDM licence enrolment reply had no enrolment number (shape=%s)", _body_shape(body))
        raise AbdmIdentityError(
            "abdm_no_enrolment_returned", "ABDM returned no enrolment number for this licence"
        )
    addresses = [
        value.strip()
        for value in (profile.get("phrAddress") or [])
        if isinstance(value, str) and value.strip()
    ]
    await otp_session.finish(session_id)
    is_new = body.get("isNew")
    state_value = profile.get("enrolmentState")
    return DocumentEnrolment(
        enrolment_number=number.strip(),
        enrolment_state=state_value if isinstance(state_value, str) else None,
        abha_address=addresses[0] if addresses else None,
        is_new=is_new if isinstance(is_new, bool) else None,
    )


# ---------------------------------------------------------- login by ABHA


def _login_id_for(hint: str, value: str) -> str:
    if hint == "abha-number":
        return hyphenate_abha(value)
    if hint == "aadhaar":
        return value
    if hint == "mobile":
        digits = "".join(ch for ch in value if ch.isdigit())
        if len(digits) != 10:
            raise AbdmIdentityError("abdm_identifier_required", "communication mobile must be 10 digits")
        return digits
    address = value.strip()
    if "@" not in address or " " in address:
        raise AbdmIdentityError("abha_address_invalid", "Enter the ABHA address to verify")
    return address


async def request_login_otp(
    *,
    abha_number: str | None = None,
    aadhaar: str | None = None,
    abha_address: str | None = None,
    mobile: str | None = None,
    address_otp_system: str = "abdm",
    facility_id: str,
    started_by: str,
    patient_id: str | None = None,
    resends: int = 0,
) -> OtpRequested:
    """Leg one of proving an EXISTING ABHA belongs to the person at the desk.

    Exactly one identifier. ABHA number and Aadhaar are the existing paths.
    ABHA address and communication mobile can return several accounts; the
    desk chooses one later. The identifier is not stored.
    """
    supplied = {
        "abha-number": abha_number,
        "aadhaar": aadhaar,
        "abha-address": abha_address,
        "mobile": mobile,
    }
    present = [hint for hint, value in supplied.items() if value is not None]
    if len(present) != 1:
        raise AbdmIdentityError(
            "abdm_identifier_required",
            "exactly one of ABHA number, Aadhaar, ABHA address or mobile is required",
        )
    login_hint = present[0]
    if address_otp_system not in ADDRESS_OTP_SYSTEMS:
        raise AbdmIdentityError("abdm_otp_system_invalid", "unsupported OTP system")
    if address_otp_system != "abdm" and login_hint != "abha-address":
        raise AbdmIdentityError(
            "abdm_otp_system_invalid", "only an ABHA address can choose its OTP system"
        )
    otp_system = address_otp_system if login_hint == "abha-address" else _LOGIN_OTP_SYSTEMS[login_hint]
    login_id = _login_id_for(login_hint, supplied[login_hint] or "")
    hold_subject = None if patient_id else _hold_subject(login_hint, login_id)
    if not resends:
        await otp_session.refuse_if_held(
            facility_id=facility_id, patient_id=patient_id, hold_subject=hold_subject,
            purpose=OtpPurpose.LOGIN_BY_ABHA, method=login_hint,
        )
    settings = get_settings()
    body = (
        await _post(
            settings.abdm_path_phr_login_request_otp
            if login_hint == "abha-address"
            else settings.abdm_path_login_request_otp,
            {
                "scope": _login_scope(login_hint, otp_system),
                "loginHint": login_hint,
                "otpSystem": otp_system,
                "loginId": encrypt_for_abdm(login_id),
            },
        )
    ).body

    session = await otp_session.start(
        abdm_txn_id=_txn_id(body),
        purpose=OtpPurpose.LOGIN_BY_ABHA,
        facility_id=facility_id,
        started_by=started_by,
        patient_id=patient_id,
        login_hint=login_hint,
        otp_system=otp_system,
        resends=resends,
        hold_subject=hold_subject,
    )
    await otp_session.hold_further_otps(session)
    return OtpRequested(
        session_id=session.session_id,
        masked_mobile=(body.get("message") if isinstance(body, dict) else None),
        resends_remaining=otp_session.MAX_RESENDS - resends,
    )


def _hold_subject(login_hint: str, login_id: str) -> str | None:
    """Whom to hold further OTPs for when there is no chart yet.

    An Aadhaar number gets none: this server keeps no form of one outside the
    patient's own encrypted identifier, and UIDAI limits its OTPs itself.
    """
    if login_hint == "aadhaar":
        return None
    return keyed_digest(f"abdm-otp-hold:{login_hint}", login_id.casefold())


@dataclass(frozen=True)
class FoundProfile:
    """One ABHA on a mobile number, as ABDM shows it before any OTP."""

    index: int
    abha_number: str
    name: str | None
    gender: str | None


@dataclass(frozen=True)
class FoundProfiles:
    session_id: str
    profiles: tuple[FoundProfile, ...]


def _masked_abha(number: str) -> str:
    """ABDM masks these already. A full number still never reaches the desk
    before the person has proved it is theirs."""
    shown = number.strip()
    digits = shown.replace("-", "")
    if re.fullmatch(r"\d{14}", digits):
        return f"xx-xxxx-xxxx-xx{digits[-2:]}"
    return shown


def _fits_mask(masked: str, number: str) -> bool:
    shown, full = masked.replace("-", ""), number.replace("-", "")
    return len(shown) == len(full) and all(
        not a.isdigit() or a == b for a, b in zip(shown, full, strict=True)
    )


async def search_abha_by_mobile(
    *, mobile: str, facility_id: str, started_by: str, patient_id: str | None = None
) -> FoundProfiles:
    """ "Find ABHA": the profiles on a mobile number. No OTP is sent (VRFY_ABHA_302)."""
    number = _login_id_for("mobile", mobile)
    body = (
        await _post(
            get_settings().abdm_path_abha_search,
            {"scope": ["search-abha"], "mobile": encrypt_for_abdm(number)},
        )
    ).body
    # ABDM wraps the one result in a list.
    result = body[0] if isinstance(body, list) and body else body
    found = result.get("ABHA") if isinstance(result, dict) else None
    profiles = tuple(
        FoundProfile(
            index=row["index"],
            abha_number=_masked_abha(row["ABHANumber"]),
            name=_name(row),
            gender=row.get("gender") if isinstance(row.get("gender"), str) else None,
        )
        for row in (found if isinstance(found, list) else [])
        if isinstance(row, dict)
        and isinstance(row.get("index"), int)
        and isinstance(row.get("ABHANumber"), str)
    )
    if not profiles:
        raise AbdmIdentityError("abha_not_found_for_mobile", NO_ABHA_ON_MOBILE)
    search_txn = _txn_id(result)
    session = await otp_session.start(
        abdm_txn_id=search_txn,
        purpose=OtpPurpose.LOGIN_BY_ABHA,
        facility_id=facility_id,
        started_by=started_by,
        patient_id=patient_id,
        login_hint="index",
        otp_system="abdm",
        stage=STAGE_PROFILE_CHOICE,
        hold_subject=None if patient_id else _hold_subject("index", number),
        search_txn_id=search_txn,
        search_profiles=[{"index": p.index, "abha_number": p.abha_number} for p in profiles],
    )
    return FoundProfiles(session_id=session.session_id, profiles=profiles)


async def request_profile_otp(
    *, session_id: str, index: int, facility_id: str, started_by: str
) -> OtpRequested:
    """Send the OTP for the profile the patient picked, or send it again.

    Every OTP after the first counts as a resend, also for another profile of
    the same search: they all go to the same phone.
    """
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.LOGIN_BY_ABHA
    )
    if session.started_by != str(started_by):
        raise otp_session.OtpSessionMismatch
    if session.stage not in (STAGE_PROFILE_CHOICE, STAGE_PROFILE_OTP):
        raise AbdmIdentityError("enrolment_stage_invalid", "Search by mobile number first")
    if index not in [profile["index"] for profile in session.search_profiles or []]:
        raise AbdmIdentityError(
            "abha_account_not_in_selection", "Choose one of the ABHA profiles ABDM returned"
        )
    resends = 0
    if session.stage == STAGE_PROFILE_OTP:
        session.resend_allowed()
        resends = session.resends + 1
    else:
        await otp_session.refuse_if_held(
            facility_id=facility_id, patient_id=session.patient_id,
            hold_subject=session.hold_subject, purpose=session.purpose, method="index",
        )
    body = (
        await _post(
            get_settings().abdm_path_login_request_otp,
            {
                "scope": _SEARCH_OTP_SCOPE,
                "loginHint": "index",
                "loginId": encrypt_for_abdm(str(index)),
                "otpSystem": "abdm",
                "txnId": session.search_txn_id,
            },
        )
    ).body
    session = otp_session.with_updates(
        session,
        abdm_txn_id=_txn_id(body),
        stage=STAGE_PROFILE_OTP,
        chosen_index=index,
        resends=resends,
        created_at=datetime.now(UTC).isoformat(),
    )
    await otp_session.save(session)
    await otp_session.hold_further_otps(session)
    return OtpRequested(
        session_id=session.session_id,
        masked_mobile=body.get("message") if isinstance(body.get("message"), str) else None,
        resends_remaining=otp_session.MAX_RESENDS - resends,
    )


def _refuse_other_profile(session: OtpSession, numbers: list[str]) -> None:
    """VRFY_ABHA_305: open the profile the patient picked and no other."""
    chosen = next(
        (p["abha_number"] for p in session.search_profiles or [] if p["index"] == session.chosen_index),
        None,
    )
    if chosen is None or len(numbers) != 1 or not _fits_mask(chosen, numbers[0]):
        raise AbdmIdentityError(
            "abdm_bad_response", "ABDM did not return the ABHA profile that was chosen"
        )


async def resend_otp(
    *,
    session_id: str,
    purpose: OtpPurpose,
    facility_id: str,
    started_by: str,
    abha_number: str | None = None,
    aadhaar: str | None = None,
    abha_address: str | None = None,
    mobile: str | None = None,
) -> OtpRequested:
    """Ask ABDM for a fresh OTP for the same desk attempt (workbook CRT_ABHA_106,
    VRFY_ABHA_305/405).

    The identifier is re-supplied by the desk because the session deliberately
    never stored it. The old session is consumed only after the gateway accepted
    the new request, so a failed resend leaves the previous OTP usable.
    """
    session = await otp_session.load(session_id, facility_id=facility_id, purpose=purpose)
    if session.started_by != str(started_by):
        raise otp_session.OtpSessionMismatch
    session.resend_allowed()
    if session.login_hint == "index":
        # Sent again through request_profile_otp, which knows the chosen profile.
        raise AbdmIdentityError("abdm_resend_unsupported", "choose the ABHA profile to send this OTP again")
    if session.login_hint == "aadhaar" and aadhaar is None:
        raise AbdmIdentityError("abdm_identifier_required", "this exchange was started with an Aadhaar number")
    if session.login_hint == "abha-number" and abha_number is None:
        raise AbdmIdentityError("abdm_identifier_required", "this exchange was started with an ABHA number")
    if session.login_hint == "abha-address" and abha_address is None:
        raise AbdmIdentityError("abdm_identifier_required", "this exchange was started with an ABHA address")
    if session.login_hint == "mobile" and mobile is None:
        raise AbdmIdentityError("abdm_identifier_required", "this exchange was started with a communication mobile")
    common = {
        "facility_id": facility_id,
        "started_by": started_by,
        "patient_id": session.patient_id,
        "resends": session.resends + 1,
    }
    if purpose is OtpPurpose.ENROL_BY_AADHAAR:
        if aadhaar is None:
            raise AbdmIdentityError("abdm_identifier_required", "enrolment resend requires the Aadhaar number")
        if not session.consent_code:
            raise AbdmIdentityError(
                "enrolment_consent_required",
                "Enrolment requires an explicit patient consent grant",
            )
        requested = await request_aadhaar_otp(
            aadhaar=aadhaar,
            consent=EnrolmentConsent(
                granted=True,
                code=session.consent_code,
                version=session.consent_version or "",
                language=session.consent_language or "en",
            ),
            consent_granted_at=session.consent_granted_at,
            **common,
        )
    elif purpose is OtpPurpose.LOGIN_BY_ABHA:
        requested = await request_login_otp(
            abha_number=abha_number,
            aadhaar=aadhaar,
            abha_address=abha_address,
            mobile=mobile,
            # A resend keeps the OTP system the desk chose; an older session
            # without one was a mobile OTP.
            address_otp_system=(
                session.otp_system
                if session.login_hint == "abha-address" and session.otp_system
                else "abdm"
            ),
            **common,
        )
    else:
        raise AbdmIdentityError("abdm_resend_unsupported", "this exchange cannot be resent")
    await otp_session.finish(session_id)
    return requested


def _full_abha_number(value: object) -> str | None:
    """A complete 14-digit ABHA number, hyphenated; None if absent or masked."""
    if not isinstance(value, str):
        return None
    digits = value.replace("-", "").strip()
    return hyphenate_abha(digits) if re.fullmatch(r"\d{14}", digits) else None


def _issued_from_address_login(body: dict) -> AbhaIssued:
    """Parse /v3/phr/web/login/abha/verify, which answers with users[], not accounts[].

    One ABHA address is one account, so anything other than exactly one active
    user is refused rather than guessed. The number is kept only when ABDM sent
    it in full; the collection's own example masks it.
    """
    users = [user for user in body.get("users") or [] if isinstance(user, dict)]
    if len(users) != 1:
        raise AbdmIdentityError(
            "abdm_account_selection_required", "ABDM did not return one verified ABHA address"
        )
    user = users[0]
    address = user.get("abhaAddress")
    if not isinstance(address, str) or "@" not in address or " " in address.strip():
        raise AbdmIdentityError("abdm_bad_response", "ABDM did not return the verified ABHA address")
    if user.get("status") not in (None, "ACTIVE"):
        raise AbdmIdentityError("abdm_account_inactive", "This ABHA account is not active")
    full_name = user.get("fullName")
    return AbhaIssued(
        abha_number=_full_abha_number(user.get("abhaNumber")) or "",
        abha_address=address.strip(),
        linking_token=_profile_token(body),
        name=full_name.strip() if isinstance(full_name, str) and full_name.strip() else _name(user),
        gender=user.get("gender") if isinstance(user.get("gender"), str) else None,
        date_of_birth=user.get("dateOfBirth") if isinstance(user.get("dateOfBirth"), str) else None,
        token_kind=AbhaProfileTokenKind.PHR.value,
    )


async def verify_login_otp(
    *, session_id: str, otp: str, facility_id: str, consume_session: bool = True
) -> AbhaIssued:
    """Leg two: the OTP proves the patient holds this ABHA."""
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.LOGIN_BY_ABHA
    )
    if session.login_hint == "index" and session.stage != STAGE_PROFILE_OTP:
        raise AbdmIdentityError("enrolment_stage_invalid", "Choose an ABHA profile and send the OTP first")
    address_login = session.login_hint == "abha-address"
    settings = get_settings()

    body = (
        await _post(
            settings.abdm_path_phr_login_verify if address_login else settings.abdm_path_login_verify,
            {
                # Same scope as the request leg; a session from before
                # login_hint existed was necessarily an ABHA-number login.
                "scope": _login_scope(session.login_hint or "abha-number", session.otp_system),
                "authData": {
                    "authMethods": ["otp"],
                    "otp": {
                        "txnId": session.abdm_txn_id,
                        "otpValue": encrypt_for_abdm(otp),
                    },
                },
            },
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")

    # M1 profile/login/verify has a different response from enrollment.
    # An HTTP 200 can carry authResult=failed. Never fall back to an enrolment
    # profile or guess between accounts when the login result is ambiguous.
    if body.get("authResult") != "success":
        raise AbdmIdentityError("abdm_auth_failed", "ABDM did not verify this OTP")
    await otp_session.release_hold(session)
    if address_login:
        issued = _issued_from_address_login(body)
        if consume_session:
            await otp_session.finish(session_id)
        return issued
    accounts = body.get("accounts")
    if not isinstance(accounts, list) or not accounts:
        # NHA's expected wording for an identifier with no ABHA behind it.
        if session.login_hint == "mobile":
            raise AbdmIdentityError(
                "abha_not_found_for_mobile",
                "ABHA Number not found. We did not find any ABHA number linked to this "
                "mobile number. Please use ABHA linked mobile number",
            )  # VRFY_ABHA_302
        if session.login_hint == "aadhaar":
            raise AbdmIdentityError(
                "abha_not_found_for_aadhaar", "NO ABHA user registered with this Aadhaar Number"
            )  # VRFY_ABHA_403
        raise AbdmIdentityError("abdm_account_selection_required", "ABDM did not return a verified account")
    choices: list[tuple[str, str | None]] = []
    for account in accounts:
        if not isinstance(account, dict):
            continue
        number = account.get("ABHANumber") or account.get("abhaNumber")
        if not isinstance(number, str) or not number.strip():
            continue
        choices.append((number.replace("-", "").strip(), _name(account)))
    if session.login_hint == "index":
        _refuse_other_profile(session, [number for number, _display in choices])
    if len(choices) > 1:
        token = _profile_token(body)
        if not token:
            raise AbdmIdentityError(
                "abdm_bad_response",
                "ABDM returned several accounts without a selection credential",
            )
        next_txn = body.get("txnId")
        await otp_session.save(otp_session.with_updates(
            session,
            abdm_txn_id=next_txn if isinstance(next_txn, str) and next_txn else session.abdm_txn_id,
            stage="account_select",
            selection_token=token,
            account_choices=[number for number, _display in choices],
        ))
        return AbhaIssued(
            abha_number="",
            abha_address=None,
            linking_token=None,
            name=None,
            gender=None,
            date_of_birth=None,
            next_step="account_select",
            account_choices=tuple(choices),
        )
    if len(choices) != 1:
        raise AbdmIdentityError("abdm_account_selection_required", "ABDM did not return one verified account")
    profile = next(
        account for account in accounts
        if isinstance(account, dict)
        and str(account.get("ABHANumber") or account.get("abhaNumber") or "").replace("-", "").strip() == choices[0][0]
    )
    if profile.get("status") not in (None, "ACTIVE"):
        raise AbdmIdentityError("abdm_account_inactive", "This ABHA account is not active")
    abha_number = profile.get("ABHANumber") or profile.get("abhaNumber")
    token = _profile_token(body)
    if session.login_hint == "mobile":
        token = await _profile_token_for_only_account(session, body, choices[0][0], token)
    if consume_session:
        await otp_session.finish(session_id)
    return AbhaIssued(
        abha_number=abha_number,
        abha_address=_address(profile),
        linking_token=token,
        name=_name(profile),
        gender=profile.get("gender"),
        date_of_birth=profile.get("dob") or profile.get("dateOfBirth"),
    )


async def _confirm_account(*, abha_number: str, txn_id: str, selection_token: str) -> dict:
    """Exchange a mobile login's T-token for the chosen account's own X-token."""
    body = (
        await _call(
            "POST",
            get_settings().abdm_path_login_verify_user,
            {"ABHANumber": hyphenate_abha(abha_number), "txnId": txn_id},
            extra_headers={"T-token": _bearer(selection_token)},
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    if body.get("authResult") not in (None, "success"):
        raise AbdmIdentityError("abdm_auth_failed", "ABDM did not accept this account")
    returned = body.get("ABHANumber") or body.get("abhaNumber")
    if isinstance(returned, str) and returned.replace("-", "").strip() not in ("", abha_number):
        raise AbdmIdentityError("abdm_bad_response", "ABDM confirmed a different ABHA number")
    return body


async def _profile_token_for_only_account(
    session: OtpSession, body: dict, abha_number: str, selection_token: str | None
) -> str | None:
    """A mobile login answers with a T-token even when it finds one account.

    NHA: call login/verify/user in every case. The T-token is not a profile
    credential, and reading the profile or card with it is refused (ABDM-1094).
    The OTP has already proved this ABHA, so a failed exchange costs the card,
    not the link.
    """
    if not selection_token:
        return None
    next_txn = body.get("txnId")
    try:
        confirmed = await _confirm_account(
            abha_number=abha_number,
            txn_id=next_txn if isinstance(next_txn, str) and next_txn else session.abdm_txn_id,
            selection_token=selection_token,
        )
    except (AbdmRejected, AbdmUnavailable, AbdmIdentityError) as exc:
        log.warning("ABDM mobile login gave no profile credential (%s)", type(exc).__name__)
        return None
    return _profile_token(confirmed)


async def select_login_account(
    *, session_id: str, abha_number: str, facility_id: str
) -> AbhaIssued:
    """Bind the account the desk chose. A number outside the OTP result is refused."""
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.LOGIN_BY_ABHA
    )
    if session.stage != "account_select" or not session.selection_token:
        raise AbdmIdentityError(
            "enrolment_stage_invalid",
            "Choose an account only after ABDM returns more than one",
        )
    chosen = abha_number.replace("-", "").strip()
    if chosen not in (session.account_choices or []):
        raise AbdmIdentityError(
            "abha_account_not_in_selection",
            "That ABHA number was not one of the accounts ABDM returned",
        )
    body = await _confirm_account(
        abha_number=chosen,
        txn_id=session.abdm_txn_id,
        selection_token=session.selection_token,
    )
    profile = body.get("ABHAProfile") if isinstance(body.get("ABHAProfile"), dict) else body
    return AbhaIssued(
        abha_number=hyphenate_abha(chosen),
        abha_address=_address(profile) if isinstance(profile, dict) else None,
        # Never the selection token in its place: ABDM refuses it for the
        # profile and card, and storing it would promise a card we cannot fetch.
        linking_token=_profile_token(body),
        name=_name(profile) if isinstance(profile, dict) else None,
        gender=profile.get("gender") if isinstance(profile, dict) else None,
        date_of_birth=(profile.get("dob") or profile.get("dateOfBirth")) if isinstance(profile, dict) else None,
    )


@dataclass(frozen=True)
class AbhaCard:
    content: bytes
    media_type: str


@dataclass(frozen=True)
class AbhaProfileView:
    abha_number: str | None
    abha_address: str | None
    name: str | None
    gender: str | None
    status: str | None
    kyc_verified: bool | None
    #: The rest of what CRT_ABHA_113 calls "all profile details", for display.
    date_of_birth: str | None = None
    mobile: str | None = None
    address: str | None = None
    district: str | None = None
    state: str | None = None
    pincode: str | None = None
    #: A data: URI of ABDM's JPEG or PNG; None for anything else.
    photo: str | None = None


# -------------------------------- enrolment continuation (same ABDM txn)


def _bearer(token: str) -> str:
    value = token.strip()
    return value if value.lower().startswith("bearer ") else f"Bearer {value}"


async def request_enrolment_mobile_otp(
    *,
    session_id: str,
    mobile: str,
    facility_id: str,
    started_by: str,
    resend: bool = False,
) -> OtpRequested:
    """CRT_ABHA_108/109: communication-mobile OTP inside the enrolment txn.

    The mobile number is encrypted for the gateway and is not stored. A failed
    gateway call leaves the previous stage in place.
    """
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    if session.started_by != str(started_by):
        raise otp_session.OtpSessionMismatch
    if resend:
        _require_stage(session, STAGE_MOBILE_OTP)
    else:
        _require_stage(session, STAGE_MOBILE_PENDING, STAGE_MOBILE_OTP)
    if session.stage == STAGE_MOBILE_OTP:
        # Asking again is a resend whichever route it came by. The plain request
        # route used to send without a wait or a count at this stage.
        session.resend_allowed()
        resends = session.resends + 1
    else:
        await otp_session.refuse_if_held(
            facility_id=facility_id, patient_id=session.patient_id,
            purpose=OtpPurpose.ENROL_BY_AADHAAR, method="mobile",
        )
        resends = 0
    settings = get_settings()
    body = (
        await _post(
            settings.abdm_path_enrol_request_otp,
            {
                "txnId": session.abdm_txn_id,
                "scope": ["abha-enrol", "mobile-verify"],
                "loginHint": "mobile",
                "otpSystem": "abdm",
                "loginId": encrypt_for_abdm(mobile),
            },
        )
    ).body
    next_txn = session.abdm_txn_id
    if isinstance(body, dict):
        for key in ("txnId", "transactionId", "txnID"):
            value = body.get(key)
            if isinstance(value, str) and value:
                next_txn = value
                break
    sent = otp_session.with_updates(
        session,
        abdm_txn_id=next_txn,
        stage=STAGE_MOBILE_OTP,
        resends=resends,
        created_at=datetime.now(UTC).isoformat(),
    )
    await otp_session.save(sent)
    await otp_session.hold_further_otps(sent, "mobile")
    return OtpRequested(
        session_id=session.session_id,
        masked_mobile=(body.get("message") if isinstance(body, dict) else None),
        resends_remaining=otp_session.MAX_RESENDS - resends,
    )


async def verify_enrolment_mobile_otp(
    *, session_id: str, otp: str, facility_id: str
) -> None:
    """Verify the communication-mobile OTP, then leave the session for address selection."""
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    _require_stage(session, STAGE_MOBILE_OTP)
    settings = get_settings()
    body = (
        await _post(
            settings.abdm_path_enrol_auth_by_abdm,
            {
                "scope": ["abha-enrol", "mobile-verify"],
                "authData": {
                    "authMethods": ["otp"],
                    "otp": {
                        "timeStamp": _abdm_timestamp(),
                        "txnId": session.abdm_txn_id,
                        "otpValue": encrypt_for_abdm(otp),
                    },
                },
            },
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    if body.get("authResult") not in (None, "success"):
        raise AbdmIdentityError("abdm_auth_failed", "ABDM did not verify this OTP")
    accounts = body.get("accounts")
    if isinstance(accounts, list) and len(accounts) > 1:
        raise AbdmIdentityError(
            "abdm_account_selection_required",
            "ABDM returned more than one account; the desk must not pick the first",
        )
    next_txn = body.get("txnId")
    await otp_session.release_hold(session, "mobile")
    await otp_session.save(otp_session.with_updates(
        session,
        abdm_txn_id=next_txn if isinstance(next_txn, str) and next_txn else session.abdm_txn_id,
        stage=STAGE_ADDRESS_PENDING,
    ))


async def list_enrolment_address_suggestions(
    *, session_id: str, facility_id: str
) -> tuple[str, ...]:
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    _require_stage(session, STAGE_ADDRESS_PENDING)
    settings = get_settings()
    body = (
        await _call(
            "GET",
            settings.abdm_path_enrol_suggestion,
            extra_headers={"Transaction_Id": session.abdm_txn_id},
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    suggestions = _string_list(body.get("abhaAddressList"))
    if not suggestions:
        raise AbdmIdentityError(
            "abdm_no_address_suggestions",
            "ABDM returned no ABHA address suggestions",
        )
    await otp_session.save(otp_session.with_updates(session, suggested_addresses=list(suggestions)))
    return suggestions


#: CRT_ABHA_112's rules for an address the desk types. The maximum counts the
#: "@sbx"/"@abdm" ending, so the name itself has fewer characters to spend.
ADDRESS_MIN_LENGTH = 8
ADDRESS_MAX_LENGTH = 18


def _bare_address(address: str) -> str:
    """The name without our own CM ending; any other ending is left to fail."""
    suffix = f"@{get_settings().abdm_x_cm_id}"
    value = address.strip()
    return value[: -len(suffix)] if value.lower().endswith(suffix.lower()) else value


def custom_address_valid(name: str) -> bool:
    full_length = len(name) + 1 + len(get_settings().abdm_x_cm_id)
    return (
        len(name) >= ADDRESS_MIN_LENGTH
        and full_length <= ADDRESS_MAX_LENGTH
        # Letters, digits, dot and underscore; a letter or digit at each end.
        and re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9._]*[A-Za-z0-9])?", name) is not None
        and name.count(".") <= 1
        and name.count("_") <= 1
    )


def address_already_taken(detail: object) -> bool:
    """Whether ABDM's refusal says the address is in use.

    NHA documents no code for it, so the words are all there is. Only this
    yes/no leaves the function: refusal text can echo what was sent.
    """
    texts: list[str] = []

    def visit(value: object, depth: int = 0) -> None:
        if depth > 5:
            return
        if isinstance(value, str):
            texts.append(value.lower())
        elif isinstance(value, dict):
            for child in value.values():
                visit(child, depth + 1)
        elif isinstance(value, list):
            for child in value[:50]:
                visit(child, depth + 1)

    visit(detail)
    return any(
        re.search(
            r"already\b.*\b(exist|taken|use|registered|assigned)|\bexists?\b|\btaken\b|\bin use\b"
            # "Service not available" is an outage, so this one must name the address.
            r"|address\b.*\bnot available",
            text,
        )
        and not re.search(r"not exist|does ?n.t exist|request id", text)
        for text in texts
    )


async def submit_enrolment_abha_address(
    *,
    session_id: str,
    abha_address: str,
    facility_id: str,
) -> str:
    """Bind the chosen ABHA address in the same enrolment transaction."""
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    _require_stage(session, STAGE_ADDRESS_PENDING)
    # enrol/suggestion offers bare names ("suprabhakumari1009") and
    # enrol/abha-address takes them bare, answering with the full address in
    # preferredAbhaAddress. Requiring "@" refused every suggestion ABDM made
    # (live, 6 Oct 2026). A suggestion can also be 18 characters without its
    # ending, longer than a typed address may be, so it skips the rules.
    chosen = _bare_address(abha_address)
    offered = {_bare_address(address) for address in session.suggested_addresses or []}
    if chosen not in offered and not custom_address_valid(chosen):
        raise AbdmIdentityError(
            "abha_address_invalid", "This ABHA address does not meet the ABHA address rules"
        )
    settings = get_settings()
    body = (
        await _post(
            settings.abdm_path_enrol_abha_address,
            {"txnId": session.abdm_txn_id, "abhaAddress": chosen, "preferred": 1},
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    preferred = body.get("preferredAbhaAddress")
    return preferred.strip() if isinstance(preferred, str) and preferred.strip() else chosen


async def keep_existing_abha_address(
    *, session_id: str, facility_id: str, known_address: str | None, profile_token: str | None
) -> str:
    """CRT_ABHA_112 (a): finish the enrolment on the address this ABHA already has."""
    session = await otp_session.load(
        session_id, facility_id=facility_id, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    _require_stage(session, STAGE_ADDRESS_PENDING)
    address = known_address
    if not address and profile_token:
        address = (await fetch_abha_profile(profile_token=profile_token)).abha_address
    if not address:
        raise AbdmIdentityError(
            "abha_address_none", "This ABHA has no address yet. Choose or create one."
        )
    return address


def _profile_text(body: dict, *keys: str) -> str | None:
    for key in keys:
        value = body.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _profile_birth(body: dict) -> str | None:
    """dd-mm-yyyy, or as much of it as ABDM holds; some ABHAs have a year only."""
    whole = _profile_text(body, "dateOfBirth", "dob")
    if whole:
        return whole
    year, month, day = (body.get(k) for k in ("yearOfBirth", "monthOfBirth", "dayOfBirth"))
    parts = [str(part).strip() if part is not None else "" for part in (day, month, year)]
    if not parts[2].isdigit():
        return None
    if not (parts[0].isdigit() and parts[1].isdigit()):
        return parts[2]
    return f"{int(parts[0]):02d}-{int(parts[1]):02d}-{parts[2]}"


def _profile_photo(body: dict) -> str | None:
    """The photo only if it really is one: it is rendered in the desk's page."""
    encoded = _profile_text(body, "profilePhoto", "kycPhoto")
    if not encoded or len(encoded) > 2_000_000:
        return None
    try:
        decoded = base64.b64decode("".join(encoded.split()), validate=True)
    except ValueError:
        return None
    if decoded.startswith(b"\xff\xd8\xff"):
        media = "image/jpeg"
    elif decoded.startswith(b"\x89PNG\r\n\x1a\n"):
        media = "image/png"
    else:
        return None
    return f"data:{media};base64,{base64.b64encode(decoded).decode()}"


def _profile_details(body: dict) -> dict[str, str | None]:
    return {
        "date_of_birth": _profile_birth(body),
        "mobile": _profile_text(body, "mobile", "mobileNumber"),
        "address": _profile_text(body, "address"),
        "district": _profile_text(body, "districtName"),
        "state": _profile_text(body, "stateName"),
        "pincode": _profile_text(body, "pincode", "pinCode"),
        "photo": _profile_photo(body),
    }


async def fetch_abha_profile(
    *, profile_token: str, token_kind: str = AbhaProfileTokenKind.ABHA.value
) -> AbhaProfileView:
    settings = get_settings()
    phr = token_kind == AbhaProfileTokenKind.PHR.value
    body = (
        await _call(
            "GET",
            settings.abdm_path_phr_profile if phr else settings.abdm_path_profile_account,
            extra_headers={"X-token": _bearer(profile_token)},
        )
    ).body
    if not isinstance(body, dict):
        raise AbdmIdentityError("abdm_bad_response", "gateway returned a non-object body")
    if phr:
        # PHR profile: abhaAddress/fullName/abhaNumber (possibly masked)/kycStatus.
        address = body.get("abhaAddress")
        full_name = body.get("fullName")
        return AbhaProfileView(
            abha_number=_full_abha_number(body.get("abhaNumber")),
            abha_address=address.strip() if isinstance(address, str) and address.strip() else None,
            name=full_name.strip() if isinstance(full_name, str) and full_name.strip() else _name(body),
            gender=body.get("gender") if isinstance(body.get("gender"), str) else None,
            status=body.get("status") if isinstance(body.get("status"), str) else None,
            kyc_verified=(body["kycStatus"] == "VERIFIED") if isinstance(body.get("kycStatus"), str) else None,
            **_profile_details(body),
        )
    kyc = body.get("kycVerified")
    return AbhaProfileView(
        abha_number=body.get("ABHANumber") if isinstance(body.get("ABHANumber"), str) else None,
        abha_address=(
            body["preferredAbhaAddress"].strip()
            if isinstance(body.get("preferredAbhaAddress"), str) and body["preferredAbhaAddress"].strip()
            else None
        ),
        name=_name(body),
        gender=body.get("gender") if isinstance(body.get("gender"), str) else None,
        status=body.get("status") if isinstance(body.get("status"), str) else None,
        kyc_verified=kyc if isinstance(kyc, bool) else None,
        **_profile_details(body),
    )


_CARD_ACCEPT = "image/png, image/jpeg, application/pdf, */*;q=0.5"


async def fetch_abha_card(
    *, profile_token: str, token_kind: str = AbhaProfileTokenKind.ABHA.value
) -> AbhaCard:
    settings = get_settings()
    phr = token_kind == AbhaProfileTokenKind.PHR.value
    response = await _call(
        "GET",
        settings.abdm_path_phr_card if phr else settings.abdm_path_profile_abha_card,
        # The client defaults to Accept: application/json. The card is an image,
        # so NHA answers that with 406 "Could not find acceptable representation"
        # (surfaced as 400 on the PHR card, 29 Sep 2026). Ask for what it sends.
        extra_headers={"X-Token": _bearer(profile_token), "Accept": _CARD_ACCEPT},
        parse_json=False,
    )
    content = response.body if isinstance(response.body, bytes | bytearray) else b""
    if not content:
        raise AbdmIdentityError("abdm_no_abha_card", "ABDM returned an empty ABHA card")
    media_type = "image/png"
    declared = (response.media_type or "").split(";")[0].strip().lower()
    if phr and (declared.startswith("image/") or declared == "application/pdf"):
        media_type = declared
    return AbhaCard(content=bytes(content), media_type=media_type)
