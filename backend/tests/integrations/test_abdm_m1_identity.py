"""ABDM M1 — ABHA enrolment and login.

FULLY MOCKED. No ABDM credentials, no network, no sandbox. CI must never hold
ABDM credentials and these tests must stay that way; the RSA key below is
generated per run and exists only in memory.

WHAT THESE ASSERT

Not "the happy path returns a number" — that is the least interesting property
and the easiest to fake. The assertions here are about the things that would be
findings:

  - the Aadhaar number is ENCRYPTED before it goes anywhere, and never appears
    in a request body, a session, or a log;
  - a transaction started at one facility cannot be completed from another;
  - a session opened for enrolment cannot be spent on a login;
  - a response that carries no ABHA number is a failure, not a silent success
    that writes an unverified identity onto a patient record.
"""
from __future__ import annotations

import base64
import json
import logging

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from app.integrations.abdm.client import AbdmRejected, AbdmResponse
from app.integrations.abdm.identity import crypto, otp_session, service
from app.integrations.abdm.identity.enrolment_consent import (
    ENROLMENT_CONSENT_CODE,
    ENROLMENT_CONSENT_VERSION,
    EnrolmentConsent,
)
from app.integrations.abdm.identity.otp_session import (
    OtpPurpose,
    OtpSessionMismatch,
    OtpSessionNotFound,
)

pytestmark = pytest.mark.asyncio

AADHAAR = "999988887777"
FACILITY_A = "11111111-1111-1111-1111-111111111111"
FACILITY_B = "22222222-2222-2222-2222-222222222222"
STAFF = "33333333-3333-3333-3333-333333333333"
CONSENT = EnrolmentConsent(
    granted=True,
    code=ENROLMENT_CONSENT_CODE,
    version=ENROLMENT_CONSENT_VERSION,
    language="en",
)


@pytest.fixture(scope="module")
def rsa_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture(autouse=True)
def _abdm_public_key(monkeypatch, rsa_key):
    pem = rsa_key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode()

    class _S:
        abdm_public_key_pem = pem
        abdm_abha_base_url = "https://abha.test/abha/api"
        abdm_path_enrol_request_otp = "/v3/enrollment/request/otp"
        abdm_path_enrol_by_aadhaar = "/v3/enrollment/enrol/byAadhaar"
        abdm_path_enrol_auth_by_abdm = "/v3/enrollment/auth/byAbdm"
        abdm_path_enrol_suggestion = "/v3/enrollment/enrol/suggestion"
        abdm_path_enrol_abha_address = "/v3/enrollment/enrol/abha-address"
        abdm_path_profile_account = "/v3/profile/account"
        abdm_path_profile_abha_card = "/v3/profile/account/abha-card"
        abdm_path_login_request_otp = "/v3/profile/login/request/otp"
        abdm_path_login_verify = "/v3/profile/login/verify"
        abdm_path_phr_login_request_otp = "/v3/phr/web/login/abha/request/otp"
        abdm_path_phr_login_verify = "/v3/phr/web/login/abha/verify"
        abdm_path_phr_profile = "/v3/phr/web/login/profile/abha-profile"
        abdm_path_phr_card = "/v3/phr/web/login/profile/abha/phr-card"
        abdm_path_login_verify_user = "/v3/profile/login/verify/user"
        abdm_x_cm_id = "sbx"

    monkeypatch.setattr(crypto, "get_settings", lambda: _S())
    monkeypatch.setattr(service, "get_settings", lambda: _S())
    return _S


class _FakeRedis:
    """In-memory stand-in. TTLs are accepted and ignored — expiry is Redis's
    job and not what these tests are about."""

    def __init__(self) -> None:
        self.store: dict[str, str] = {}

    async def set(self, key, value, ex=None):
        self.store[key] = value

    async def get(self, key):
        return self.store.get(key)

    async def delete(self, key):
        self.store.pop(key, None)


@pytest.fixture(autouse=True)
def fake_redis(monkeypatch):
    redis = _FakeRedis()
    monkeypatch.setattr(otp_session, "get_redis", lambda: redis)
    return redis


class _Gateway:
    """Records what was POSTed so the tests can inspect the wire payload."""

    def __init__(self, responses: list[dict]):
        self._responses = list(responses)
        self.calls: list[tuple[str, dict]] = []
        self.methods: list[str] = []
        self.headers: list[dict | None] = []

    async def request(self, method, path, *, json=None, extra_headers=None, parse_json=True, **kw):
        self.calls.append((path, json))
        self.methods.append(method)
        self.headers.append(extra_headers)
        body = self._responses.pop(0) if self._responses else {}
        if isinstance(body, Exception):
            raise body
        return AbdmResponse(200, body, "req-id")

    @property
    def last_body(self) -> dict:
        return self.calls[-1][1]


def _gateway(monkeypatch, responses):
    gw = _Gateway(responses)
    monkeypatch.setattr(service, "get_abdm_client", lambda: gw)
    return gw


def _decrypt(rsa_key, b64: str) -> str:
    # /abha/api/v3/profile/public/certificate, observed 2026-09-06:
    # encryptionAlgorithm = RSA/ECB/OAEPWithSHA-1AndMGF1Padding.
    return rsa_key.decrypt(base64.b64decode(b64), padding.OAEP(
        mgf=padding.MGF1(hashes.SHA1()), algorithm=hashes.SHA1(), label=None,
    )).decode()


async def test_gateway_rejection_logs_only_safe_metadata(monkeypatch, caplog):
    class RejectingGateway:
        async def request(self, *args, **kwargs):
            raise AbdmRejected(400, {
                "code": "ABDM-1042",
                "loginId": "private-identifier",
                "message": "private-identifier secret-token",
                "errors": [{"field": "otpValue", "message": "private-otp"},
                           {"code": "private-identifier", "field": "secret-token"}],
            }, "11111111-1111-4111-8111-111111111111")

    monkeypatch.setattr(service, "get_abdm_client", lambda: RejectingGateway())
    with caplog.at_level(logging.WARNING), pytest.raises(AbdmRejected):
        await service.request_login_otp(
            abha_number="91111122223333", facility_id=FACILITY_A, started_by=STAFF,
        )
    message = " ".join(record.getMessage() for record in caplog.records)
    assert "ABDM-1042" in message
    assert "loginId" in message and "otpValue" in message
    assert "11111111-1111-4111-8111-111111111111" in message
    for private in ("private-identifier", "secret-token", "private-otp", "91111122223333"):
        assert private not in message


@pytest.mark.parametrize("number", ["91111122223333", "91-1111-2222-3333", " 91-1111-2222-3333 "])
async def test_login_encrypts_the_hyphenated_abha_number(monkeypatch, rsa_key, number):
    gw = _gateway(monkeypatch, [{"txnId": "synthetic-login-transaction"}])
    await service.request_login_otp(
        abha_number=number, facility_id=FACILITY_A, started_by=STAFF,
    )
    assert gw.calls[0][0] == "https://abha.test/abha/api/v3/profile/login/request/otp"
    assert set(gw.last_body) == {"scope", "loginHint", "otpSystem", "loginId"}
    assert gw.last_body["scope"] == ["abha-login", "mobile-verify"]
    assert gw.last_body["loginHint"] == "abha-number"
    assert gw.last_body["otpSystem"] == "abdm"
    assert _decrypt(rsa_key, gw.last_body["loginId"]) == "91-1111-2222-3333"
    assert "91111122223333" not in json.dumps(gw.last_body)
    assert "91-1111-2222-3333" not in json.dumps(gw.last_body)


# ------------------------------------------------- the Aadhaar never travels raw

async def test_the_aadhaar_number_is_encrypted_on_the_wire(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}])

    await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)

    raw = json.dumps(gw.last_body)
    assert AADHAAR not in raw, "the Aadhaar number was sent in the clear"
    # And it is genuinely OUR ciphertext, not some other field that happens to
    # be absent — decrypting it must give the number back.
    assert _decrypt(rsa_key, gw.last_body["loginId"]) == AADHAAR


#: Everything an OTP session is allowed to persist. Deliberately exhaustive.
#:
#: The first version of this test searched the stored blob for any twelve-digit
#: run, reasoning that Aadhaar is twelve digits. It failed on FACILITY_A —
#: "11111111-1111-1111-1111-111111111111" contains one. The regex was matching
#: the shape of the data rather than its meaning, which is the same mistake as
#: asserting on log prose: coincidence and violation look identical.
#:
#: An exact field set is stronger anyway. A regex asks "does anything look like
#: an Aadhaar"; this asks "is there a field here nobody agreed to store", which
#: catches a leak under ANY name, in any format, including a hashed or
#: truncated one that no pattern would match.
_ALLOWED_SESSION_FIELDS = {
    "session_id",
    "abdm_txn_id",
    "purpose",
    "facility_id",
    "started_by",
    "patient_id",
    "created_at",
    # Admitted 21 September for resend/Aadhaar-verify: a category label
    # ("abha-number"/"aadhaar", never the identifier) and a resend counter.
    "login_hint",
    # Admitted 9 October for VRFY_ABHA_102: ABDM's OTP system label
    # ("abdm"/"aadhaar"), never an identifier or OTP.
    "otp_system",
    "resends",
    "consent_code",
    "consent_version",
    "consent_language",
    "consent_granted_at",
    "stage",
    "selection_token",
    "account_choices",
    # Admitted 24 December for CRT_ABHA_112: the addresses ABDM offered, which
    # the desk already shows. Not a credential and not the patient's identifier.
    "suggested_addresses",
    # Admitted 24 December for VRFY_ABHA_302-306, before there is a chart: a keyed
    # digest for the 30-minute hold (none for an Aadhaar), and the masked profiles
    # of a mobile search with the one the patient picked.
    "hold_subject",
    "search_txn_id",
    "search_profiles",
    "chosen_index",
}


async def test_the_otp_session_stores_no_field_nobody_agreed_to(monkeypatch, fake_redis):
    _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}])

    await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)

    assert fake_redis.store, "nothing was written — the test is not exercising storage"
    for raw in fake_redis.store.values():
        stored = json.loads(raw)
        unexpected = set(stored) - _ALLOWED_SESSION_FIELDS
        assert not unexpected, (
            f"the OTP session gained field(s) {sorted(unexpected)}. If one of them "
            f"carries identity material, it now outlives the request in Redis."
        )
        # And the number itself, by value, wherever it might have been put.
        assert AADHAAR not in raw, "the Aadhaar number was persisted to Redis"


async def test_the_aadhaar_number_is_never_logged(monkeypatch, caplog):
    _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}])

    with caplog.at_level(logging.DEBUG):
        await service.request_aadhaar_otp(
            aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
        , consent=CONSENT)

    assert AADHAAR not in " ".join(r.getMessage() for r in caplog.records)


async def test_the_otp_is_encrypted_too(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [
        {"txnId": "abdm-txn-1"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "token": "tok"},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)
    await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None, facility_id=FACILITY_A
    )

    otp_field = gw.last_body["authData"]["otp"]["otpValue"]
    assert "123456" not in json.dumps(gw.last_body)
    assert _decrypt(rsa_key, otp_field) == "123456"


async def test_enrolment_mobile_is_national_digits_while_otp_is_encrypted(monkeypatch, rsa_key):
    """Supplied M1 byAadhaar 200 sample: mobile is not RSA ciphertext."""
    gw = _gateway(monkeypatch, [
        {"txnId": "abdm-txn-1"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "token": "tok"},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF,
     consent=CONSENT)
    await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile="9876543210",
        facility_id=FACILITY_A,
    )
    otp_payload = gw.last_body["authData"]["otp"]
    assert otp_payload["mobile"] == "9876543210"
    assert _decrypt(rsa_key, otp_payload["otpValue"]) == "123456"
    assert "timeStamp" not in otp_payload  # Optional, not an invented null value.


# ------------------------------------------------------------ scope and purpose

async def test_a_transaction_cannot_be_completed_from_another_facility(monkeypatch):
    _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)

    with pytest.raises(OtpSessionMismatch):
        await service.enrol_by_aadhaar_otp(
            session_id=requested.session_id, otp="123456", mobile=None,
            facility_id=FACILITY_B,
        )


async def test_an_enrolment_session_cannot_be_spent_on_a_login(monkeypatch):
    _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)

    with pytest.raises(OtpSessionMismatch):
        await service.verify_login_otp(
            session_id=requested.session_id, otp="123456", facility_id=FACILITY_A
        )


async def test_abdm_transaction_id_is_not_returned_to_the_caller(monkeypatch):
    """The client gets OUR session id. Handing it ABDM's transaction id would
    let a browser drive the second leg against ABDM directly."""
    _gateway(monkeypatch, [{"txnId": "abdm-txn-SECRET"}])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)
    assert requested.session_id != "abdm-txn-SECRET"
    assert "abdm-txn-SECRET" not in requested.session_id


# ------------------------------------------------------- refusing bad responses

async def test_a_response_with_no_transaction_id_is_a_failure(monkeypatch):
    """Building a session on a misread response would strand the second leg."""
    _gateway(monkeypatch, [{"message": "OTP sent"}])

    with pytest.raises(service.AbdmIdentityError) as caught:
        await service.request_aadhaar_otp(
            aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
        , consent=CONSENT)
    assert caught.value.code == "abdm_bad_response"


async def test_an_enrolment_with_no_abha_number_is_not_a_success(monkeypatch):
    """The dangerous shape: a 200 that looks fine and carries no identity.

    Treating it as success would write a verified identity onto a patient
    record on the strength of an empty answer.
    """
    _gateway(monkeypatch, [
        {"txnId": "abdm-txn-1"},
        {"ABHAProfile": {}},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)

    with pytest.raises(service.AbdmIdentityError) as caught:
        await service.enrol_by_aadhaar_otp(
            session_id=requested.session_id, otp="123456", mobile=None,
            facility_id=FACILITY_A,
        )
    assert caught.value.code == "abdm_no_abha_returned"


async def test_a_failed_verification_leaves_the_session_alive(monkeypatch, fake_redis):
    """A mistyped digit must not mean starting the whole exchange again — ABDM
    counts attempts within its own transaction."""
    _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}, {"ABHAProfile": {}}])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)

    with pytest.raises(service.AbdmIdentityError):
        await service.enrol_by_aadhaar_otp(
            session_id=requested.session_id, otp="000000", mobile=None,
            facility_id=FACILITY_A,
        )

    session = await otp_session.load(
        requested.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR
    )
    assert session.abdm_txn_id == "abdm-txn-1"


async def test_a_successful_enrolment_consumes_the_session(monkeypatch):
    _gateway(monkeypatch, [
        {"txnId": "abdm-txn-1"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012", "name": "Test Patient"}},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)
    issued = await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None, facility_id=FACILITY_A
    )
    assert issued.abha_number == "91-1234-5678-9012"

    with pytest.raises(OtpSessionNotFound):
        await otp_session.load(
            requested.session_id, facility_id=FACILITY_A,
            purpose=OtpPurpose.ENROL_BY_AADHAAR,
        )


# --------------------------------------------------------------- field aliases

@pytest.mark.parametrize("txn_field", ["txnId", "transactionId", "txnID"])
async def test_transaction_id_is_read_under_any_of_abdms_names(monkeypatch, txn_field):
    """ABDM has used all three across versions. Accepting each is cheaper than
    a flow that dies on a rename — and cheaper than picking one and being
    wrong half the time."""
    _gateway(monkeypatch, [{txn_field: "abdm-txn-1"}])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)
    assert requested.session_id


@pytest.mark.parametrize("profile_key", ["ABHAProfile", "abhaProfile"])
@pytest.mark.parametrize("number_key", ["ABHANumber", "abhaNumber"])
async def test_profile_is_read_under_either_casing(monkeypatch, profile_key, number_key):
    _gateway(monkeypatch, [
        {"txnId": "t"},
        {profile_key: {number_key: "91-1111-2222-3333"}},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF
    , consent=CONSENT)
    issued = await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None, facility_id=FACILITY_A
    )
    assert issued.abha_number == "91-1111-2222-3333"


# ------------------------------------------------------------- key not configured

async def test_no_public_key_means_refusal_not_plaintext(monkeypatch):
    """Every available degradation here means sending an Aadhaar number in the
    clear, so there is no degradation — it raises."""
    class _S:
        abdm_public_key_pem = None

    monkeypatch.setattr(crypto, "get_settings", lambda: _S())

    with pytest.raises(crypto.AbdmPublicKeyMissing):
        crypto.encrypt_for_abdm(AADHAAR)


async def test_the_placeholder_is_treated_as_absent(monkeypatch):
    """`change-me` is what ships in .env.example; it must not be used as a key."""
    class _S:
        abdm_public_key_pem = "change-me"

    monkeypatch.setattr(crypto, "get_settings", lambda: _S())

    with pytest.raises(crypto.AbdmPublicKeyMissing):
        crypto.encrypt_for_abdm(AADHAAR)


async def test_v3_login_uses_the_verified_account_not_enrolment_profile(monkeypatch):
    """Shape from supplied M1 collection; identities/tokens are synthetic."""
    _gateway(monkeypatch, [
        {"txnId": "login-test"},
        {"authResult": "success", "token": "synthetic-account-token", "accounts": [
            {"ABHANumber": "91-1111-2222-3333", "preferredAbhaAddress": "test@sbx",
             "name": "Synthetic Patient", "status": "ACTIVE"},
        ]},
    ])
    request = await service.request_login_otp(
        abha_number="91-1111-2222-3333", facility_id=FACILITY_A, started_by=STAFF,
    )
    result = await service.verify_login_otp(
        session_id=request.session_id, otp="123456", facility_id=FACILITY_A,
    )
    assert result.abha_number == "91-1111-2222-3333"
    assert result.abha_address == "test@sbx"
    assert result.name == "Synthetic Patient"


@pytest.mark.parametrize("auth_result,accounts", [
    ("failed", [{"ABHANumber": "91-1111-2222-3333", "status": "ACTIVE"}]),
    (None, [{"ABHANumber": "91-1111-2222-3333", "status": "ACTIVE"}]),
    ("success", []),
    ("success", [{"ABHANumber": "91-1111-2222-3333", "status": "DEACTIVATED"}]),
    ("success", []),
])
async def test_login_never_guesses_an_account_or_accepts_failed_auth(monkeypatch, auth_result, accounts):
    _gateway(monkeypatch, [{"txnId": "login-test"},
        {"authResult": auth_result, "token": "synthetic", "accounts": accounts}])
    request = await service.request_login_otp(
        abha_number="91-1111-2222-3333", facility_id=FACILITY_A, started_by=STAFF,
    )
    with pytest.raises(service.AbdmIdentityError):
        await service.verify_login_otp(
            session_id=request.session_id, otp="123456", facility_id=FACILITY_A,
        )
    await otp_session.load(request.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.LOGIN_BY_ABHA)


async def test_enrolment_address_list_becomes_a_scalar(monkeypatch):
    _gateway(monkeypatch, [{"txnId": "enrol-test"}, {"tokens": {"token": "synthetic"},
        "ABHAProfile": {"ABHANumber": "91-1111-2222-3333", "phrAddress": ["test@sbx"],
                        "firstName": "Synthetic", "lastName": "Patient"}}])
    request = await service.request_aadhaar_otp(aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT)
    result = await service.enrol_by_aadhaar_otp(
        session_id=request.session_id, otp="123456", mobile=None, facility_id=FACILITY_A,
    )
    assert result.abha_address == "test@sbx"
    assert result.name == "Synthetic Patient"


# --- Aadhaar-OTP verification of an existing ABHA and resend (21 September) ---


async def test_login_by_aadhaar_uses_the_aadhaar_verify_scope_on_both_legs(monkeypatch, rsa_key):
    """Workbook VRFY_ABHA_101/401: the request leg encrypts the Aadhaar and asks
    for the aadhaar-verify scope; the verify leg must quote that same scope
    back from the session, not re-derive it from anything the client sends."""
    gw = _gateway(monkeypatch, [
        {"txnId": "abdm-txn-a"},
        {"authResult": "success", "token": "t", "accounts": [
            {"ABHANumber": "91-1111-2222-3333", "status": "ACTIVE", "name": "Test"}]},
    ])
    requested = await service.request_login_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, patient_id="p1"
    )
    first = gw.calls[0][1]
    assert first["scope"] == ["abha-login", "aadhaar-verify"]
    assert first["loginHint"] == "aadhaar" and first["otpSystem"] == "aadhaar"
    assert _decrypt(rsa_key, first["loginId"]) == AADHAAR
    assert AADHAAR not in gw.calls[0][0]

    issued = await service.verify_login_otp(
        session_id=requested.session_id, otp="123456", facility_id=FACILITY_A
    )
    assert gw.calls[1][1]["scope"] == ["abha-login", "aadhaar-verify"]
    assert issued.abha_number == "91-1111-2222-3333"


async def test_login_by_abha_number_still_uses_the_mobile_verify_scope(monkeypatch):
    gw = _gateway(monkeypatch, [{"txnId": "abdm-txn-b"}])
    await service.request_login_otp(
        abha_number="91111122223333", facility_id=FACILITY_A, started_by=STAFF
    )
    assert gw.last_body["scope"] == ["abha-login", "mobile-verify"]
    assert gw.last_body["loginHint"] == "abha-number" and gw.last_body["otpSystem"] == "abdm"


@pytest.mark.parametrize("kwargs", [{}, {"abha_number": "91111122223333", "aadhaar": AADHAAR}])
async def test_login_requires_exactly_one_identifier(monkeypatch, kwargs):
    gw = _gateway(monkeypatch, [{"txnId": "never"}])
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.request_login_otp(facility_id=FACILITY_A, started_by=STAFF, **kwargs)
    assert exc.value.code == "abdm_identifier_required"
    assert gw.calls == [], "nothing may reach the gateway without a single identifier"


async def test_a_session_from_before_login_hint_existed_verifies_as_an_abha_number_login(monkeypatch, fake_redis):
    """Sessions written by the previous release carry no login_hint; they were
    necessarily ABHA-number logins and must keep working across the deploy."""
    gw = _gateway(monkeypatch, [{"authResult": "success", "token": "t", "accounts": [
        {"ABHANumber": "91-1111-2222-3333", "status": "ACTIVE"}]}])
    legacy = {"session_id": "legacy", "abdm_txn_id": "abdm-txn-old", "purpose": "login_by_abha",
              "facility_id": FACILITY_A, "started_by": STAFF, "patient_id": "p1",
              "created_at": "2026-09-20T00:00:00+00:00"}
    fake_redis.store["abdm:otp:legacy"] = json.dumps(legacy)
    await service.verify_login_otp(session_id="legacy", otp="123456", facility_id=FACILITY_A)
    assert gw.last_body["scope"] == ["abha-login", "mobile-verify"]


async def test_resend_issues_a_fresh_transaction_bound_to_the_same_patient_and_consumes_the_old_session(monkeypatch, fake_redis):
    """Workbook CRT_ABHA_106 / VRFY_ABHA_305/405. A resend is a new gateway
    request with txnId "" and a new session; the old session is spent only after
    the gateway accepted the new request, and the counter advances."""
    gw = _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}, {"txnId": "abdm-txn-2"}])
    first = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, patient_id="p1"
    , consent=CONSENT)
    old = await otp_session.load(first.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR)
    aged = json.loads(fake_redis.store[f"abdm:otp:{first.session_id}"])
    aged["created_at"] = "2026-09-20T00:00:00+00:00"  # cooldown elapsed
    fake_redis.store[f"abdm:otp:{first.session_id}"] = json.dumps(aged)

    second = await service.resend_otp(
        session_id=first.session_id, purpose=OtpPurpose.ENROL_BY_AADHAAR,
        facility_id=FACILITY_A, started_by=STAFF, aadhaar=AADHAAR,
    )
    assert second.session_id != first.session_id
    assert second.resends_remaining == otp_session.MAX_RESENDS - 1
    assert gw.calls[1][1]["txnId"] == "" and gw.calls[1][1]["scope"] == ["abha-enrol"]
    with pytest.raises(OtpSessionNotFound):
        await otp_session.load(first.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR)
    fresh = await otp_session.load(second.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR)
    assert fresh.patient_id == old.patient_id == "p1"
    assert fresh.abdm_txn_id == "abdm-txn-2" and fresh.resends == 1
    for raw in fake_redis.store.values():
        assert AADHAAR not in raw, "a resend must not start storing the identifier"


async def test_resend_inside_the_cooldown_is_refused_without_touching_the_gateway(monkeypatch):
    gw = _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}, {"txnId": "never"}])
    first = await service.request_aadhaar_otp(aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT)
    with pytest.raises(otp_session.OtpResendTooSoon) as exc:
        await service.resend_otp(
            session_id=first.session_id, purpose=OtpPurpose.ENROL_BY_AADHAAR,
            facility_id=FACILITY_A, started_by=STAFF, aadhaar=AADHAAR,
        )
    assert 0 < exc.value.retry_after_seconds <= otp_session.RESEND_COOLDOWN_SECONDS
    assert len(gw.calls) == 1
    # The original OTP stays usable.
    await otp_session.load(first.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR)


async def test_resends_are_capped_per_desk_attempt(monkeypatch, fake_redis):
    gw = _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}, {"txnId": "never"}])
    first = await service.request_aadhaar_otp(aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT)
    stored = json.loads(fake_redis.store[f"abdm:otp:{first.session_id}"])
    stored |= {"created_at": "2026-09-20T00:00:00+00:00", "resends": otp_session.MAX_RESENDS}
    fake_redis.store[f"abdm:otp:{first.session_id}"] = json.dumps(stored)
    with pytest.raises(otp_session.OtpResendExhausted):
        await service.resend_otp(
            session_id=first.session_id, purpose=OtpPurpose.ENROL_BY_AADHAAR,
            facility_id=FACILITY_A, started_by=STAFF, aadhaar=AADHAAR,
        )
    assert len(gw.calls) == 1


async def test_resend_refuses_another_staff_member_another_facility_and_a_swapped_identifier(monkeypatch, fake_redis):
    gw = _gateway(monkeypatch, [{"txnId": "abdm-txn-1"}, {"txnId": "never"}])
    first = await service.request_login_otp(aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF)
    stored = json.loads(fake_redis.store[f"abdm:otp:{first.session_id}"])
    stored["created_at"] = "2026-09-20T00:00:00+00:00"
    fake_redis.store[f"abdm:otp:{first.session_id}"] = json.dumps(stored)
    common = {"session_id": first.session_id, "purpose": OtpPurpose.LOGIN_BY_ABHA}
    with pytest.raises(OtpSessionMismatch):
        await service.resend_otp(facility_id=FACILITY_A, started_by="someone-else", aadhaar=AADHAAR, **common)
    with pytest.raises(OtpSessionMismatch):
        await service.resend_otp(facility_id=FACILITY_B, started_by=STAFF, aadhaar=AADHAAR, **common)
    # Started with Aadhaar: an ABHA number cannot be substituted mid-exchange.
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.resend_otp(facility_id=FACILITY_A, started_by=STAFF, abha_number="91111122223333", **common)
    assert exc.value.code == "abdm_identifier_required"
    assert len(gw.calls) == 1


# --- enrolment consent, mobile continuation, address, NHA card (21 September) ---


async def test_enrolment_without_a_grant_never_reaches_the_gateway(monkeypatch):
    gw = _gateway(monkeypatch, [{"txnId": "must-not-be-used"}])
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.request_aadhaar_otp(
            aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=None,
        )
    assert exc.value.code == "enrolment_consent_required"
    assert gw.calls == []


async def test_a_declined_or_untranslated_consent_is_refused(monkeypatch):
    gw = _gateway(monkeypatch, [{"txnId": "must-not-be-used"}])
    declined = EnrolmentConsent(False, ENROLMENT_CONSENT_CODE, ENROLMENT_CONSENT_VERSION, "en")
    # English and Hindi are offered; any other language has no consent text.
    hindi = EnrolmentConsent(True, ENROLMENT_CONSENT_CODE, ENROLMENT_CONSENT_VERSION, "ta")
    with pytest.raises(service.AbdmIdentityError) as declined_exc:
        await service.request_aadhaar_otp(
            aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=declined,
        )
    with pytest.raises(service.AbdmIdentityError) as hindi_exc:
        await service.request_aadhaar_otp(
            aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=hindi,
        )
    assert declined_exc.value.code == "enrolment_consent_refused"
    assert hindi_exc.value.code == "enrolment_consent_language_unavailable"
    assert gw.calls == []


async def test_by_aadhaar_sends_the_captured_consent_not_a_hardcoded_fallback(monkeypatch):
    gw = _gateway(monkeypatch, [
        {"txnId": "abdm-txn-1"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "tokens": {"token": "profile-token"}},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT,
    )
    issued = await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None,
        facility_id=FACILITY_A, consume_session=False,
    )
    assert gw.calls[1][1]["consent"] == {"code": "abha-enrollment", "version": "1.4"}
    assert issued.linking_token == "profile-token"
    assert issued.next_step == "mobile_verify"
    alive = await otp_session.load(
        requested.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR,
    )
    assert alive.stage == "mobile_pending"
    assert "profile-token" not in alive.to_json()


async def test_mobile_continuation_stays_in_the_enrolment_transaction(monkeypatch, rsa_key, fake_redis):
    gw = _gateway(monkeypatch, [
        {"txnId": "enrol-txn"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "tokens": {"token": "profile-token"}},
        {"txnId": "mobile-txn", "message": "OTP sent"},
        {"authResult": "success", "txnId": "mobile-txn", "accounts": []},
        {"txnId": "mobile-txn", "abhaAddressList": ["alpha@sbx", "beta@sbx"]},
        {"txnId": "mobile-txn", "preferredAbhaAddress": "beta@sbx"},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, patient_id="p1", consent=CONSENT,
    )
    await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None,
        facility_id=FACILITY_A, consume_session=False,
    )
    mobile = await service.request_enrolment_mobile_otp(
        session_id=requested.session_id, mobile="9876543210",
        facility_id=FACILITY_A, started_by=STAFF,
    )
    assert mobile.session_id == requested.session_id
    mobile_body = gw.calls[2][1]
    assert mobile_body["txnId"] == "enrol-txn"
    assert mobile_body["scope"] == ["abha-enrol", "mobile-verify"]
    assert mobile_body["loginHint"] == "mobile" and mobile_body["otpSystem"] == "abdm"
    assert _decrypt(rsa_key, mobile_body["loginId"]) == "9876543210"
    assert "9876543210" not in json.dumps(fake_redis.store)
    await service.verify_enrolment_mobile_otp(
        session_id=requested.session_id, otp="654321", facility_id=FACILITY_A,
    )
    suggestions = await service.list_enrolment_address_suggestions(
        session_id=requested.session_id, facility_id=FACILITY_A,
    )
    assert suggestions == ("alpha@sbx", "beta@sbx")
    assert gw.methods[4] == "GET"
    assert gw.headers[4]["Transaction_Id"] == "mobile-txn"
    bound = await service.submit_enrolment_abha_address(
        session_id=requested.session_id, abha_address="beta@sbx", facility_id=FACILITY_A,
    )
    assert bound == "beta@sbx"
    assert gw.calls[5][1] == {"txnId": "mobile-txn", "abhaAddress": "beta", "preferred": 1}


async def test_address_refusal_keeps_the_continuation_session(monkeypatch):
    _gateway(monkeypatch, [
        {"txnId": "enrol-txn"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "tokens": {"token": "t"}},
        {"message": "OTP sent"},
        {"authResult": "success", "accounts": [{"ABHANumber": "91-1"}]},
        AbdmRejected(400, {"code": "ABDM-9999"}, "rid"),
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT,
    )
    await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None,
        facility_id=FACILITY_A, consume_session=False,
    )
    await service.request_enrolment_mobile_otp(
        session_id=requested.session_id, mobile="9876543210",
        facility_id=FACILITY_A, started_by=STAFF,
    )
    await service.verify_enrolment_mobile_otp(
        session_id=requested.session_id, otp="654321", facility_id=FACILITY_A,
    )
    with pytest.raises(AbdmRejected):
        await service.submit_enrolment_abha_address(
            session_id=requested.session_id, abha_address="already.taken@sbx", facility_id=FACILITY_A,
        )
    alive = await otp_session.load(
        requested.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR,
    )
    assert alive.stage == "address_pending"


async def _address_pending(monkeypatch, address_answer, *answers):
    gw = _gateway(monkeypatch, [
        {"txnId": "enrol-txn"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "tokens": {"token": "t"}},
        {"txnId": "mobile-txn", "message": "OTP sent"},
        {"txnId": "mobile-txn", "authResult": "success", "accounts": [{"ABHANumber": "91-1"}]},
        address_answer,
        *answers,
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT,
    )
    await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile="9876543210",
        facility_id=FACILITY_A, consume_session=False,
    )
    await service.request_enrolment_mobile_otp(
        session_id=requested.session_id, mobile="9876543210", facility_id=FACILITY_A, started_by=STAFF,
    )
    await service.verify_enrolment_mobile_otp(
        session_id=requested.session_id, otp="654321", facility_id=FACILITY_A,
    )
    return gw, requested.session_id


async def test_a_bare_suggestion_is_sent_bare_and_bound_as_abdm_returns_it(monkeypatch):
    # enrol/suggestion offered "suprabhakumari1009" with no suffix and the
    # desk refused it before calling ABDM (live, 6 Oct 2026).
    # It is 18 characters before "@sbx", longer than an address may be typed:
    # ABDM's own suggestions are not held to the rules for a typed one.
    gw, session_id = await _address_pending(
        monkeypatch, {"txnId": "mobile-txn", "abhaAddressList": ["suprabhakumari1009"]},
        {"txnId": "mobile-txn", "preferredAbhaAddress": "suprabhakumari1009@sbx"})
    await service.list_enrolment_address_suggestions(session_id=session_id, facility_id=FACILITY_A)
    bound = await service.submit_enrolment_abha_address(
        session_id=session_id, abha_address="suprabhakumari1009", facility_id=FACILITY_A,
    )
    assert bound == "suprabhakumari1009@sbx"
    assert gw.calls[-1][1]["abhaAddress"] == "suprabhakumari1009"


@pytest.mark.parametrize("address", ["", "two words", "x@", "name@sbx@sbx"])
async def test_a_malformed_address_never_reaches_abdm(monkeypatch, address):
    gw, session_id = await _address_pending(monkeypatch, {"preferredAbhaAddress": "unused@sbx"})
    calls = len(gw.calls)
    with pytest.raises(service.AbdmIdentityError):
        await service.submit_enrolment_abha_address(
            session_id=session_id, abha_address=address, facility_id=FACILITY_A,
        )
    assert len(gw.calls) == calls


async def test_several_mobile_accounts_are_not_reduced_to_the_first(monkeypatch):
    _gateway(monkeypatch, [
        {"txnId": "enrol-txn"},
        {"ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "tokens": {"token": "t"}},
        {"message": "OTP sent"},
        {"authResult": "success", "accounts": [{"ABHANumber": "1"}, {"ABHANumber": "2"}]},
    ])
    requested = await service.request_aadhaar_otp(
        aadhaar=AADHAAR, facility_id=FACILITY_A, started_by=STAFF, consent=CONSENT,
    )
    await service.enrol_by_aadhaar_otp(
        session_id=requested.session_id, otp="123456", mobile=None,
        facility_id=FACILITY_A, consume_session=False,
    )
    await service.request_enrolment_mobile_otp(
        session_id=requested.session_id, mobile="9876543210",
        facility_id=FACILITY_A, started_by=STAFF,
    )
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.verify_enrolment_mobile_otp(
            session_id=requested.session_id, otp="654321", facility_id=FACILITY_A,
        )
    assert exc.value.code == "abdm_account_selection_required"
    alive = await otp_session.load(
        requested.session_id, facility_id=FACILITY_A, purpose=OtpPurpose.ENROL_BY_AADHAAR,
    )
    assert alive.stage == "mobile_otp"


async def test_profile_and_card_use_the_x_token_header(monkeypatch):
    png = b"\x89PNG\r\n\x1a\nsynthetic"
    gw = _gateway(monkeypatch, [
        {"ABHANumber": "91-1234-5678-9012", "preferredAbhaAddress": "beta@sbx", "name": "Synthetic", "status": "ACTIVE"},
        png,
    ])
    profile = await service.fetch_abha_profile(profile_token="synthetic-profile")
    card = await service.fetch_abha_card(profile_token="synthetic-profile")
    assert profile.abha_address == "beta@sbx"
    assert card.content == png
    assert gw.methods == ["GET", "GET"]
    assert gw.headers[0]["X-token"] == "Bearer synthetic-profile"
    assert gw.headers[1]["X-Token"] == "Bearer synthetic-profile"
    assert gw.calls[0][0].endswith("/v3/profile/account")
    assert gw.calls[1][0].endswith("/v3/profile/account/abha-card")


async def test_several_login_accounts_are_not_reduced_to_the_first(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [
        {"txnId": "login-txn"},
        {"authResult": "success", "txnId": "login-txn", "token": "selection-token", "accounts": [
            {"ABHANumber": "91-1111-2222-3333", "name": "First", "status": "ACTIVE"},
            {"ABHANumber": "91-4444-5555-6666", "name": "Second", "status": "ACTIVE"},
        ]},
        {"authResult": "success", "ABHANumber": "91-4444-5555-6666", "preferredAbhaAddress": "second@sbx", "tokens": {"token": "profile-token"}},
    ])
    requested = await service.request_login_otp(
        mobile="9876543210", facility_id=FACILITY_A, started_by=STAFF,
    )
    assert gw.last_body["loginHint"] == "mobile"
    assert gw.last_body["scope"] == ["abha-login", "mobile-verify"]
    assert _decrypt(rsa_key, gw.last_body["loginId"]) == "9876543210"
    issued = await service.verify_login_otp(
        session_id=requested.session_id, otp="123456", facility_id=FACILITY_A,
    )
    assert issued.next_step == "account_select"
    assert [number for number, _name in issued.account_choices] == ["91111122223333", "91444455556666"]
    assert issued.linking_token is None
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.select_login_account(
            session_id=requested.session_id, abha_number="91000000000000", facility_id=FACILITY_A,
        )
    assert exc.value.code == "abha_account_not_in_selection"
    chosen = await service.select_login_account(
        session_id=requested.session_id, abha_number="91-4444-5555-6666", facility_id=FACILITY_A,
    )
    assert chosen.abha_number == "91-4444-5555-6666"
    assert chosen.abha_address == "second@sbx"
    assert gw.calls[2][1]["ABHANumber"] == "91-4444-5555-6666"
    assert gw.headers[2]["T-token"] == "Bearer selection-token"
    assert "selection-token" not in json.dumps(issued.account_choices)


# ------------------------------------------ ABHA-address (PHR) login — M1 collection
# "ABHA Address Verification via Mobile OTP" is its own family: /v3/phr/web/login/abha/*
# with scope abha-address-login, answering users[] + tokens, not accounts[]. It was
# previously sent to /v3/profile/login/* with the ABHA-number scope.
_PHR_VERIFIED = {
    "message": "OTP verified successfully",
    "authResult": "success",
    "users": [{
        "abhaAddress": "singh128@sbx", "fullName": "Deepak Kumar Singh",
        "abhaNumber": "91-6167-8028-XXXX", "status": "ACTIVE", "kycStatus": "VERIFIED",
    }],
    "tokens": {"token": "phr-x-token", "expiresIn": 1800, "refreshToken": "phr-refresh", "refreshExpiresIn": 1296000},
}


async def test_abha_address_login_uses_the_phr_family_and_its_own_scope(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [{"txnId": "phr-txn", "message": "OTP sent"}, _PHR_VERIFIED])
    requested = await service.request_login_otp(
        abha_address="singh128@sbx", facility_id=FACILITY_A, started_by=STAFF,
    )
    path, body = gw.calls[0]
    assert path == "https://abha.test/abha/api/v3/phr/web/login/abha/request/otp"
    assert body["scope"] == ["abha-address-login", "mobile-verify"]
    assert body["loginHint"] == "abha-address" and body["otpSystem"] == "abdm"
    assert _decrypt(rsa_key, body["loginId"]) == "singh128@sbx"

    issued = await service.verify_login_otp(
        session_id=requested.session_id, otp="123456", facility_id=FACILITY_A,
    )
    path, body = gw.calls[1]
    assert path == "https://abha.test/abha/api/v3/phr/web/login/abha/verify"
    assert body["scope"] == ["abha-address-login", "mobile-verify"]
    assert body["authData"]["otp"]["txnId"] == "phr-txn"
    assert issued.abha_address == "singh128@sbx"
    assert issued.abha_number == "", "a masked number must never be kept"
    assert issued.linking_token == "phr-x-token", "the refresh token is not the profile credential"
    assert issued.token_kind == "phr"
    assert issued.name == "Deepak Kumar Singh"


async def test_abha_address_can_be_proved_with_an_aadhaar_otp(monkeypatch, rsa_key, fake_redis):
    """Workbook VRFY_ABHA_102, "ABHA Address Login, Aadhaar OTP": same PHR family,
    aadhaar-verify scope and the aadhaar OTP system on every leg, resend included."""
    gw = _gateway(
        monkeypatch,
        [{"txnId": "phr-txn-1"}, {"txnId": "phr-txn-2"}, _PHR_VERIFIED],
    )
    first = await service.request_login_otp(
        abha_address="singh128@sbx", address_otp_system="aadhaar",
        facility_id=FACILITY_A, started_by=STAFF, patient_id="p1",
    )
    scope = ["abha-address-login", "aadhaar-verify"]
    assert gw.calls[0][1]["scope"] == scope and gw.calls[0][1]["otpSystem"] == "aadhaar"
    aged = json.loads(fake_redis.store[f"abdm:otp:{first.session_id}"])
    aged["created_at"] = "2026-09-20T00:00:00+00:00"  # cooldown elapsed
    fake_redis.store[f"abdm:otp:{first.session_id}"] = json.dumps(aged)
    second = await service.resend_otp(
        session_id=first.session_id, purpose=OtpPurpose.LOGIN_BY_ABHA,
        facility_id=FACILITY_A, started_by=STAFF, abha_address="singh128@sbx",
    )
    assert gw.calls[1][1]["scope"] == scope and gw.calls[1][1]["otpSystem"] == "aadhaar"
    issued = await service.verify_login_otp(
        session_id=second.session_id, otp="123456", facility_id=FACILITY_A,
    )
    path, body = gw.calls[2]
    assert path == "https://abha.test/abha/api/v3/phr/web/login/abha/verify"
    assert body["scope"] == scope and body["authData"]["otp"]["txnId"] == "phr-txn-2"
    assert issued.abha_address == "singh128@sbx"


async def test_only_an_abha_address_chooses_its_otp_system(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [])
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.request_login_otp(
            abha_number="91-1111-2222-3333", address_otp_system="aadhaar",
            facility_id=FACILITY_A, started_by=STAFF,
        )
    assert exc.value.code == "abdm_otp_system_invalid"
    assert gw.calls == []


async def test_abha_address_login_keeps_a_fully_disclosed_number(monkeypatch, rsa_key):
    verified = json.loads(json.dumps(_PHR_VERIFIED))
    verified["users"][0]["abhaNumber"] = "91-6167-8028-0882"
    _gateway(monkeypatch, [{"txnId": "phr-txn"}, verified])
    requested = await service.request_login_otp(abha_address="singh128@sbx", facility_id=FACILITY_A, started_by=STAFF)
    issued = await service.verify_login_otp(session_id=requested.session_id, otp="123456", facility_id=FACILITY_A)
    assert issued.abha_number == "91-6167-8028-0882"


@pytest.mark.parametrize(
    ("users", "code"),
    [
        ([], "abdm_account_selection_required"),
        ([{"abhaAddress": "a@sbx"}, {"abhaAddress": "b@sbx"}], "abdm_account_selection_required"),
        ([{"abhaAddress": "singh128@sbx", "status": "DEACTIVATED"}], "abdm_account_inactive"),
        ([{"fullName": "No Address"}], "abdm_bad_response"),
    ],
)
async def test_abha_address_login_refuses_rather_than_guesses(monkeypatch, rsa_key, users, code):
    _gateway(monkeypatch, [{"txnId": "phr-txn"}, {"authResult": "success", "users": users, "tokens": {"token": "t"}}])
    requested = await service.request_login_otp(abha_address="singh128@sbx", facility_id=FACILITY_A, started_by=STAFF)
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.verify_login_otp(session_id=requested.session_id, otp="123456", facility_id=FACILITY_A)
    assert exc.value.code == code


async def test_abha_number_login_still_uses_the_profile_family(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [{"txnId": "n-txn"}])
    await service.request_login_otp(abha_number="91-1111-2222-3333", facility_id=FACILITY_A, started_by=STAFF)
    assert gw.calls[0][0] == "https://abha.test/abha/api/v3/profile/login/request/otp"
    assert gw.calls[0][1]["scope"] == ["abha-login", "mobile-verify"]


async def test_phr_profile_and_card_use_the_phr_endpoints(monkeypatch, rsa_key):
    class _Card:
        def __init__(self):
            self.calls = []

        async def request(self, method, path, *, json=None, extra_headers=None, parse_json=True, **kw):
            self.calls.append((method, path, extra_headers))
            if path.endswith("phr-card"):
                return AbdmResponse(200, b"\x89card", "rid", "image/jpeg; charset=binary")
            return AbdmResponse(200, {
                "abhaAddress": "singh128@sbx", "fullName": "Deepak Kumar Singh",
                "abhaNumber": "91-3837-7464-XXXX", "gender": "M", "status": "ACTIVE", "kycStatus": "VERIFIED",
            }, "rid")

    gw = _Card()
    monkeypatch.setattr(service, "get_abdm_client", lambda: gw)
    profile = await service.fetch_abha_profile(profile_token="phr-x-token", token_kind="phr")
    assert gw.calls[0][:2] == ("GET", "https://abha.test/abha/api/v3/phr/web/login/profile/abha-profile")
    assert gw.calls[0][2]["X-token"] == "Bearer phr-x-token"
    assert profile.abha_address == "singh128@sbx" and profile.name == "Deepak Kumar Singh"
    assert profile.abha_number is None and profile.kyc_verified is True
    card = await service.fetch_abha_card(profile_token="phr-x-token", token_kind="phr")
    assert gw.calls[1][:2] == ("GET", "https://abha.test/abha/api/v3/phr/web/login/profile/abha/phr-card")
    # 29 Sep 2026: with the client's default Accept: application/json, NHA answered
    # the card with 406 "Could not find acceptable representation".
    assert "image/png" in gw.calls[1][2]["Accept"]
    assert card.media_type == "image/jpeg" and card.content == b"\x89card"



async def test_abha_number_card_asks_for_an_image_not_json(monkeypatch, rsa_key):
    gw = _gateway(monkeypatch, [b"\x89PNG-card"])
    card = await service.fetch_abha_card(profile_token="abha-x-token")
    assert gw.calls[0][0] == "https://abha.test/abha/api/v3/profile/account/abha-card"
    accept = gw.headers[0]["Accept"]
    assert "image/png" in accept and not accept.startswith("application/json")
    assert card.content == b"\x89PNG-card"


@pytest.mark.parametrize(
    ("identifier", "code", "wording"),
    [
        ({"mobile": "9876543210"}, "abha_not_found_for_mobile",
         "We did not find any ABHA number linked to this mobile number"),
        ({"aadhaar": AADHAAR}, "abha_not_found_for_aadhaar",
         "NO ABHA user registered with this Aadhaar Number"),
    ],
)
async def test_an_identifier_with_no_abha_uses_nhas_wording(monkeypatch, rsa_key, identifier, code, wording):
    """VRFY_ABHA_302 (mobile) and VRFY_ABHA_403 (Aadhaar) name the message the
    tester looks for when ABDM verifies the OTP but finds no account."""
    _gateway(monkeypatch, [{"txnId": "login-txn"}, {"authResult": "success", "accounts": []}])
    requested = await service.request_login_otp(**identifier, facility_id=FACILITY_A, started_by=STAFF)
    with pytest.raises(service.AbdmIdentityError) as exc:
        await service.verify_login_otp(session_id=requested.session_id, otp="123456", facility_id=FACILITY_A)
    assert exc.value.code == code
    assert wording in exc.value.message
