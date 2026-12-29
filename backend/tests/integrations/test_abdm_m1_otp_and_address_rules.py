"""NHA's M1 rules for OTPs and typed ABHA addresses, through the desk's routes.

CRT_ABHA_105/106/109 and VRFY_ABHA_101-405 fix the OTP rules: six digits, Resend
after 60 seconds, two resends, then a 30-minute wait in NHA's own words.
CRT_ABHA_112 fixes the address rules and what happens when one is taken.
Gateway and Redis are stand-ins; every identity is synthetic.
"""
import base64
import json
import uuid
from datetime import UTC, datetime, timedelta

import pytest

from app.common.security import encrypt_pii
from app.integrations.abdm.client import AbdmRejected
from app.integrations.abdm.identity import otp_session, service
from tests.integrations.test_abdm_m1_identity_routes import AADHAAR, consent_for
from tests.integrations.test_abdm_m1_identity_routes import desk as desk_fixture

pytestmark = pytest.mark.asyncio
identity_desk = desk_fixture


@pytest.fixture
def desk(identity_desk):
    # A refusal rolls the session back, and a row read after that would need a
    # refresh outside the request; the ids are all these tests need from it.
    return {**identity_desk, "pid": str(identity_desk["patient"].id), "other_id": str(identity_desk["other"].id)}


MOBILE = "9876543210"
NHA_LIMIT = "Maximum OTP resend attempts reached. Please try again after 30 mins"


def _age(desk, session_id: str, seconds: int) -> None:
    key = f"abdm:otp:{session_id}"
    stored = json.loads(desk["redis"].store[key])
    stored["created_at"] = (datetime.now(UTC) - timedelta(seconds=seconds)).isoformat()
    desk["redis"].store[key] = json.dumps(stored)


async def _post(desk, path: str, **body):
    return await desk["client"].post(f"/abdm/abha{path}", json={
        "patient_id": desk["pid"], **body})


async def _start_enrolment(desk):
    await desk["db"].refresh(desk["patient"])
    return await _post(desk, "/enrol/aadhaar/request-otp", aadhaar=AADHAAR, consent=await consent_for(desk))


# ---------------------------------------------------------------- the OTP itself


@pytest.mark.parametrize("otp", ["12345", "1234567", "12345a", "1234", ""])
async def test_only_six_digits_are_an_otp(desk, otp):
    response = await _post(desk, "/login/verify-otp", session_id="any-session", otp=otp)
    assert response.status_code == 422, response.text
    assert desk["gateway"].calls == []


# ---------------------------------------------------------------- resending


async def test_resend_opens_after_sixty_seconds_and_stops_after_two(desk):
    desk["gateway"].responses = [{"txnId": f"txn-{n}"} for n in range(4)]
    first = await _start_enrolment(desk)
    assert first.json()["resends_remaining"] == 2
    session_id = first.json()["session_id"]

    _age(desk, session_id, 58)
    early = await _post(desk, "/enrol/aadhaar/resend-otp", session_id=session_id, aadhaar=AADHAAR)
    assert early.status_code == 429 and early.json()["detail"]["code"] == "otp_resend_too_soon"

    for remaining in (1, 0):
        _age(desk, session_id, 61)
        resent = await _post(desk, "/enrol/aadhaar/resend-otp", session_id=session_id, aadhaar=AADHAAR)
        assert resent.status_code == 200, resent.text
        assert resent.json()["resends_remaining"] == remaining
        session_id = resent.json()["session_id"]

    _age(desk, session_id, 600)
    third = await _post(desk, "/enrol/aadhaar/resend-otp", session_id=session_id, aadhaar=AADHAAR)
    assert third.status_code == 429
    assert third.json()["detail"]["code"] == "otp_resend_exhausted"
    assert third.json()["detail"]["message"] == NHA_LIMIT
    assert len(desk["gateway"].calls) == 3

    # "Try again after 30 mins" has to be true of starting over as well.
    again = await _start_enrolment(desk)
    assert again.status_code == 429 and again.json()["detail"]["message"] == NHA_LIMIT
    assert 0 < int(again.headers["retry-after"]) <= 1800
    assert len(desk["gateway"].calls) == 3
    assert AADHAAR not in json.dumps(desk["redis"].store)


async def _exhaust_enrolment(desk) -> str:
    desk["gateway"].responses = [{"txnId": f"txn-{n}"} for n in range(3)]
    session_id = (await _start_enrolment(desk)).json()["session_id"]
    for _ in range(2):
        _age(desk, session_id, 61)
        resent = await _post(desk, "/enrol/aadhaar/resend-otp", session_id=session_id, aadhaar=AADHAAR)
        session_id = resent.json()["session_id"]
    return session_id


async def test_the_wait_is_for_one_kind_of_otp_and_one_patient(desk):
    await _exhaust_enrolment(desk)
    desk["gateway"].responses = [{"txnId": "login-1"}, {"txnId": "login-2"}]
    # The same patient may still prove an ABHA they already hold.
    login = await _post(desk, "/login/request-otp", abha_number="91111122223333")
    assert login.status_code == 200, login.text
    # And the next patient in the queue is not affected at all.
    other = await desk["client"].post("/abdm/abha/login/request-otp", json={
        "patient_id": desk["other_id"], "aadhaar": AADHAAR})
    assert other.status_code in {200, 404}, other.text
    assert not any("hold" in key and desk["other_id"] in key for key in desk["redis"].store)


async def test_the_wait_ends_after_thirty_minutes(desk):
    await _exhaust_enrolment(desk)
    key = next(k for k in desk["redis"].store if "hold" in k)
    desk["redis"].store[key] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    desk["gateway"].responses = [{"txnId": "fresh"}]
    assert (await _start_enrolment(desk)).status_code == 200


async def test_the_last_otp_still_works_and_ends_the_wait(desk):
    session_id = await _exhaust_enrolment(desk)
    desk["gateway"].responses = [
        {"txnId": "t", "ABHAProfile": {"ABHANumber": "91-1234-5678-9012"}, "tokens": {"token": "x"}}]
    done = await _post(desk, "/enrol/aadhaar/verify-otp", session_id=session_id, otp="123456", mobile=MOBILE)
    assert done.status_code == 200, done.text
    assert not any("hold" in key for key in desk["redis"].store)


async def _mobile_pending(desk) -> str:
    desk["gateway"].responses = [
        {"txnId": "txn-1"},
        {"txnId": "txn-1", "ABHAProfile": {
            "ABHANumber": "91-1234-5678-9012", "phrAddress": ["91123456789012@sbx"]},
         "tokens": {"token": "profile-token"}},
    ]
    session_id = (await _start_enrolment(desk)).json()["session_id"]
    done = await _post(desk, "/enrol/aadhaar/verify-otp", session_id=session_id, otp="123456", mobile=MOBILE)
    assert done.status_code == 200, done.text
    return session_id


async def test_asking_for_the_mobile_otp_again_is_a_resend_whichever_route_it_uses(desk):
    session_id = await _mobile_pending(desk)
    desk["gateway"].responses = [{"txnId": f"mobile-{n}"} for n in range(5)]
    before = len(desk["gateway"].calls)
    sent = await _post(desk, "/enrol/mobile/request-otp", session_id=session_id, mobile=MOBILE)
    assert sent.json()["resends_remaining"] == 2
    repeated = await _post(desk, "/enrol/mobile/request-otp", session_id=session_id, mobile=MOBILE)
    assert repeated.status_code == 429 and repeated.json()["detail"]["code"] == "otp_resend_too_soon"
    for remaining, route in ((1, "request-otp"), (0, "resend-otp")):
        _age(desk, session_id, 61)
        sent = await _post(desk, f"/enrol/mobile/{route}", session_id=session_id, mobile=MOBILE)
        assert sent.json()["resends_remaining"] == remaining, sent.text
    _age(desk, session_id, 61)
    refused = await _post(desk, "/enrol/mobile/request-otp", session_id=session_id, mobile=MOBILE)
    assert refused.status_code == 429 and refused.json()["detail"]["message"] == NHA_LIMIT
    assert len(desk["gateway"].calls) - before == 3
    assert MOBILE not in json.dumps(desk["redis"].store)


# ---------------------------------------------------------------- the address


@pytest.mark.parametrize("name", ["abcdefgh", "12345678", "ram.kumar1", "ram_kumar1", "a.b_cdefgh1234", "RamKumar99"])
async def test_an_address_that_meets_nhas_rules(desk, name):
    assert service.custom_address_valid(name)


@pytest.mark.parametrize("name", [
    "abcdefg",            # under 8
    "abcdefghijklmno",    # 15, so 19 with "@sbx"
    ".abcdefgh", "abcdefgh.", "_abcdefgh", "abcdefgh_",
    "ab.cd.efgh", "ab_cd_efgh", "abc-defgh", "abc defgh", "ram@kumar1", "रामकुमार१२३", "",
])
async def test_an_address_that_breaks_one_of_nhas_rules(desk, name):
    assert not service.custom_address_valid(name)


async def test_the_length_limit_counts_the_ending(desk):
    assert service.custom_address_valid("abcdefghijklmn")  # 14 + "@sbx" = 18
    # Production's ending is a character longer than the sandbox's.
    service.get_settings().__class__.abdm_x_cm_id = "abdm"
    assert not service.custom_address_valid("abcdefghijklmn")
    assert service.custom_address_valid("abcdefghijklm")


async def _address_pending(desk) -> str:
    session_id = await _mobile_pending(desk)
    desk["gateway"].responses = [
        {"txnId": "m"},
        {"txnId": "m", "authResult": "success", "accounts": [{"ABHANumber": "91-1234-5678-9012"}]},
        {"txnId": "m", "abhaAddressList": ["offered.by.abdm.itself", "ramkumar", "ram.kumar"]},
    ]
    await _post(desk, "/enrol/mobile/request-otp", session_id=session_id, mobile=MOBILE)
    shown = await _post(desk, "/enrol/mobile/verify-otp", session_id=session_id, otp="123456")
    assert len(shown.json()["suggested_addresses"]) == 3, shown.text
    # The rules beside the field count this ending, and it differs in production.
    assert shown.json()["address_ending"] == "@sbx"
    return session_id


async def test_a_typed_address_is_sent_without_its_ending(desk):
    session_id = await _address_pending(desk)
    desk["gateway"].responses = [{"txnId": "m", "preferredAbhaAddress": "my.address1@sbx"}]
    saved = await _post(desk, "/enrol/abha-address", session_id=session_id, abha_address="my.address1@sbx")
    assert saved.status_code == 200, saved.text
    assert saved.json()["abha_address"] == "my.address1@sbx"
    assert desk["gateway"].calls[-1][1]["abhaAddress"] == "my.address1"


async def test_a_typed_address_that_breaks_the_rules_never_reaches_abdm(desk):
    session_id = await _address_pending(desk)
    before = len(desk["gateway"].calls)
    for address in ("short", "my..address1", "my.address1@abdm"):
        refused = await _post(desk, "/enrol/abha-address", session_id=session_id, abha_address=address)
        assert refused.status_code == 400 and refused.json()["detail"]["code"] == "abha_address_invalid"
    assert len(desk["gateway"].calls) == before


async def test_abdms_own_suggestion_is_taken_as_written(desk):
    session_id = await _address_pending(desk)
    desk["gateway"].responses = [{"txnId": "m", "preferredAbhaAddress": "offered.by.abdm.itself@sbx"}]
    saved = await _post(desk, "/enrol/abha-address", session_id=session_id, abha_address="offered.by.abdm.itself")
    assert saved.status_code == 200, saved.text


@pytest.mark.parametrize(("detail", "status", "code"), [
    ({"error": {"code": "ABDM-0000", "message": "ABHA Address already exists"}}, 409, "abha_address_exists"),
    ({"abhaAddress": "This address is already taken"}, 409, "abha_address_exists"),
    ({"error": {"message": "request with this request id already exists"}}, 400, "abha_address_refused"),
    ({"error": {"message": "Transaction does not exist"}}, 400, "abha_address_refused"),
    ({"error": {"message": "Service not available"}}, 400, "abha_address_refused"),
    ({"message": "This ABHA address is not available"}, 409, "abha_address_exists"),
    ({"message": "This transaction was already completed"}, 400, "abha_address_refused"),
    ({"code": "ABDM-9999"}, 400, "abha_address_refused"),
    (None, 400, "abha_address_refused"),
])
async def test_a_taken_address_is_said_to_exist_only_when_abdm_says_so(desk, detail, status, code):
    session_id = await _address_pending(desk)
    desk["gateway"].responses = [AbdmRejected(400, detail, "rid")]
    refused = await _post(desk, "/enrol/abha-address", session_id=session_id, abha_address="my.address1")
    assert refused.status_code == status, refused.text
    assert refused.json()["detail"]["code"] == code
    if code == "abha_address_exists":
        assert refused.json()["detail"]["message"] == "ABHA address already exists."
    # Either way the desk can pick another one in the same attempt.
    desk["gateway"].responses = [{"txnId": "m", "preferredAbhaAddress": "my.address2@sbx"}]
    saved = await _post(desk, "/enrol/abha-address", session_id=session_id, abha_address="my.address2")
    assert saved.status_code == 200, saved.text


async def test_the_desk_may_proceed_with_the_address_the_abha_already_has(desk, db):
    session_id = await _address_pending(desk)
    before = len(desk["gateway"].calls)
    kept = await _post(desk, "/enrol/abha-address/keep", session_id=session_id)
    assert kept.status_code == 200, kept.text
    assert kept.json()["abha_address"] == "91123456789012@sbx"
    assert kept.json()["next_step"] == "complete"
    assert len(desk["gateway"].calls) == before, "the chart already held it"
    again = await _post(desk, "/enrol/abha-address/keep", session_id=session_id)
    assert again.status_code == 200 and again.json() == kept.json(), "the same press, asked again"
    desk["client"].headers["Idempotency-Key"] = str(uuid.uuid4())
    later = await _post(desk, "/enrol/abha-address/keep", session_id=session_id)
    assert later.status_code == 404


async def test_keeping_an_address_the_chart_missed_asks_abdm(desk, db):
    session_id = await _address_pending(desk)
    desk["patient"].abha_address = None
    await db.commit()
    desk["gateway"].responses = [{"ABHANumber": "91-1234-5678-9012", "preferredAbhaAddress": "from.abdm@sbx"}]
    kept = await _post(desk, "/enrol/abha-address/keep", session_id=session_id)
    assert kept.status_code == 200, kept.text
    assert kept.json()["abha_address"] == "from.abdm@sbx"


async def test_there_may_be_no_address_to_keep(desk, db):
    session_id = await _address_pending(desk)
    desk["patient"].abha_address = None
    await db.commit()
    desk["gateway"].responses = [{"ABHANumber": "91-1234-5678-9012"}]
    refused = await _post(desk, "/enrol/abha-address/keep", session_id=session_id)
    assert refused.status_code == 400 and refused.json()["detail"]["code"] == "abha_address_none"


async def test_the_address_steps_belong_to_the_patient_who_started_them(desk):
    session_id = await _address_pending(desk)
    refused = await desk["client"].post("/abdm/abha/enrol/abha-address/keep", json={
        "patient_id": str(uuid.uuid4()), "session_id": session_id})
    assert refused.status_code == 404


# ---------------------------------------------------------------- the profile


JPEG = b"\xff\xd8\xff\xe0synthetic"


async def _profile(desk, db, body: dict) -> dict:
    desk["patient"].abha_profile_token_encrypted = encrypt_pii("profile-token")
    desk["patient"].abha_profile_token_key_version = 1
    await db.commit()
    desk["gateway"].responses = [body]
    response = await desk["client"].get(f"/abdm/abha/patients/{desk['patient'].id}/abha-profile")
    assert response.status_code == 200, response.text
    # A photo and home address must not outlive the visit in the desk's browser.
    assert response.headers["cache-control"] == "no-store"
    return response.json()


async def test_the_profile_shows_every_detail_abdm_holds(desk, db):
    shown = await _profile(desk, db, {
        "ABHANumber": "91-1234-5678-9012", "preferredAbhaAddress": "ram@sbx", "name": "Ram Kumar",
        "gender": "M", "dayOfBirth": "3", "monthOfBirth": "9", "yearOfBirth": "1980",
        "mobile": "******3210", "address": "Ward 4", "districtName": "PUNE", "stateName": "MAHARASHTRA",
        "pincode": "411015", "profilePhoto": base64.b64encode(JPEG).decode(), "kycVerified": True,
    })
    assert shown["date_of_birth"] == "03-09-1980"
    assert (shown["mobile"], shown["address"]) == ("******3210", "Ward 4")
    assert (shown["district"], shown["state"], shown["pincode"]) == ("PUNE", "MAHARASHTRA", "411015")
    assert shown["photo"] == "data:image/jpeg;base64," + base64.b64encode(JPEG).decode()
    # Shown, not stored: ABDM masks the mobile.
    assert desk["patient"].mobile != "******3210"


@pytest.mark.parametrize(("body", "expected"), [
    ({"yearOfBirth": 1980}, "1980"),
    ({"dayOfBirth": None, "monthOfBirth": None, "yearOfBirth": "1980"}, "1980"),
    ({"dateOfBirth": "03-09-1980"}, "03-09-1980"),
    ({}, None),
])
async def test_a_partial_birth_date_is_shown_as_partial(desk, db, body, expected):
    shown = await _profile(desk, db, {"ABHANumber": "91-1234-5678-9012", **body})
    assert shown["date_of_birth"] == expected


@pytest.mark.parametrize("photo", [
    base64.b64encode(b"<svg onload=alert(1)>").decode(), "not base64!", "", None])
async def test_only_a_real_image_becomes_a_photo(desk, db, photo):
    shown = await _profile(desk, db, {"ABHANumber": "91-1234-5678-9012", "profilePhoto": photo})
    assert shown["photo"] is None


# ---------------------------------------------------------------- mobile login


async def _mobile_login(desk, monkeypatch, *answers):
    from app.common import captcha

    async def _ok(*_args):
        return True

    monkeypatch.setattr(captcha, "check", _ok)
    desk["gateway"].responses = [
        {"txnId": "login-1"},
        {"txnId": "login-2", "authResult": "success", "token": "t-token", "accounts": [
            {"ABHANumber": "91-1234-5678-9012", "preferredAbhaAddress": "ram@sbx", "name": "Ram"}]},
        *answers,
    ]
    session_id = (await _post(desk, "/login/request-otp", mobile=MOBILE, captcha_id="c", captcha_answer="a")
                  ).json()["session_id"]
    return await _post(desk, "/login/verify-otp", session_id=session_id, otp="123456")


async def test_one_account_behind_a_mobile_still_exchanges_its_token(desk, db, monkeypatch):
    done = await _mobile_login(desk, monkeypatch, {"token": "x-token", "refreshToken": "r"})
    assert done.status_code == 200, done.text
    path, body = desk["gateway"].calls[-1]
    assert path.endswith("/v3/profile/login/verify/user")
    assert body == {"ABHANumber": "91-1234-5678-9012", "txnId": "login-2"}
    from app.common.security import decrypt_pii
    assert decrypt_pii(desk["patient"].abha_profile_token_encrypted) == "x-token"


async def test_a_failed_exchange_costs_the_card_not_the_link(desk, db, monkeypatch):
    done = await _mobile_login(desk, monkeypatch, AbdmRejected(400, {"code": "ABDM-1"}, "rid"))
    assert done.status_code == 200, done.text
    assert done.json()["abha_number"].replace("-", "") == "91123456789012"
    assert done.json()["has_nha_card"] is False
    assert desk["patient"].abha_profile_token_encrypted is None


def test_the_numbers_are_nhas():
    assert (otp_session.RESEND_COOLDOWN_SECONDS, otp_session.MAX_RESENDS) == (60, 2)
    assert otp_session.RESEND_BLOCK_SECONDS == 1800
