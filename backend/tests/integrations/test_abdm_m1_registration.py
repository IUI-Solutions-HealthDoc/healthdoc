"""NHA's M1 cases for a person the hospital has not registered yet.

VRFY_ABHA_301-304: masked profiles on a mobile number first, the OTP only for the
one the patient picks. VRFY_ABHA_305/306/308 and CRT_ABHA_116: the proved profile
fills the registration form, is linked to the chart afterwards, and never makes a
second chart for someone who has one. Gateway and Redis are stand-ins; every
identity is synthetic.
"""
import json
import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import select

from app.audit.models import AuditLog
from app.common import captcha
from app.integrations.abdm.client import AbdmRejected, AbdmUnavailable
from app.integrations.abdm.identity import otp_session, registration, service
from app.patients.models import Patient
from app.users.models import Facility, User
from tests.integrations.test_abdm_m1_identity_routes import desk as desk_fixture

pytestmark = pytest.mark.asyncio
identity_desk = desk_fixture

MOBILE = "9876543210"
ABHA = "91123456783131"
NOT_FOUND = (
    "ABHA details not found. We did not find any ABHA number linked to this mobile number. "
    "Please use an ABHA-linked mobile number."
)
SEARCHED = [{"txnId": "search-txn", "ABHA": [
    {"index": 1, "ABHANumber": "xx-xxxx-xxxx-3131", "name": "Meera Joshi", "gender": "F"},
    {"index": 2, "ABHANumber": "xx-xxxx-xxxx-4242", "name": "Ravi Joshi", "gender": "M"},
]}]
VERIFIED = {"txnId": "otp-1", "authResult": "success", "token": "profile-token", "accounts": [
    {"ABHANumber": "91-1234-5678-3131", "preferredAbhaAddress": "meera@sbx", "name": "Meera Joshi"}]}
PROFILE = {
    "ABHANumber": "91-1234-5678-3131", "preferredAbhaAddress": "meera@sbx", "name": "Meera Joshi",
    "gender": "F", "dayOfBirth": "3", "monthOfBirth": "9", "yearOfBirth": "1980", "mobile": MOBILE,
    "address": "Ward 4", "districtName": "Pune", "stateName": "MAHARASHTRA", "pincode": "411015",
}


@pytest.fixture
def desk(identity_desk, monkeypatch):
    async def passes(_id, answer):
        return answer == "right"

    monkeypatch.setattr(captcha, "check", passes)
    monkeypatch.setattr(registration, "get_redis", lambda: identity_desk["redis"])
    # A refusal rolls the session back, and a row read after that would need a
    # refresh outside the request.
    return {**identity_desk, "pid": str(identity_desk["patient"].id),
            "fid": identity_desk["facility"].id, "staff_id": identity_desk["staff"].id}


async def _post(desk, path: str, key: str | None = None, **body):
    headers = {"Idempotency-Key": key} if key else {}
    return await desk["client"].post(f"/abdm/abha{path}", json=body, headers=headers)


async def _search(desk, **extra):
    desk["gateway"].responses = [SEARCHED]
    return await _post(desk, "/search", mobile=MOBILE, captcha_id="c", captcha_answer="right", **extra)


def _age(desk, session_id: str, seconds: int) -> None:
    key = f"abdm:otp:{session_id}"
    stored = json.loads(desk["redis"].store[key])
    stored["created_at"] = (datetime.now(UTC) - timedelta(seconds=seconds)).isoformat()
    desk["redis"].store[key] = json.dumps(stored)


async def _verified(desk, *, profile=PROFILE, verified=VERIFIED):
    """Search, pick the first profile, prove it. The person has no chart."""
    session_id = (await _search(desk)).json()["session_id"]
    desk["gateway"].responses = [{"txnId": "otp-1", "message": "sent to ******3210"}, verified, profile]
    sent = await _post(desk, "/search/request-otp", session_id=session_id, index=1)
    assert sent.status_code == 200, sent.text
    return await _post(desk, "/login/verify-otp", session_id=session_id, otp="123456")


async def _chart(desk, **values) -> str:
    """A chart in this hospital that agrees with PROFILE unless told otherwise."""
    patient = Patient(**{
        "id": uuid.uuid4(), "facility_id": desk["fid"], "uhid": f"UHID-{uuid.uuid4().hex[:8]}",
        "full_name": "Meera Joshi", "sex": "female", "dob": date(1980, 9, 3), "mobile": f"+91{MOBILE}",
        "status": "active", "identity_path": "demographics_only", "created_by": desk["staff_id"], **values})
    desk["db"].add(patient)
    await desk["db"].commit()
    return str(patient.id)


async def _reload(desk, patient_id: str) -> Patient:
    return (await desk["db"].execute(
        select(Patient).where(Patient.id == uuid.UUID(patient_id)).execution_options(populate_existing=True)
    )).scalar_one()


# ---------------------------------------------------------------- the search


async def test_the_search_lists_masked_profiles_and_sends_no_otp(desk):
    found = await _search(desk)
    assert found.status_code == 200, found.text
    assert found.json()["profiles"] == [
        {"index": 1, "abha_number": "xx-xxxx-xxxx-3131", "name": "Meera Joshi", "gender": "F"},
        {"index": 2, "abha_number": "xx-xxxx-xxxx-4242", "name": "Ravi Joshi", "gender": "M"},
    ]
    [(path, body)] = desk["gateway"].calls
    assert path.endswith("/v3/profile/account/abha/search")
    assert body["scope"] == ["search-abha"] and body["mobile"] != MOBILE
    assert "search-txn" not in found.text
    assert MOBILE not in json.dumps(desk["redis"].store)
    row = (await desk["db"].execute(select(AuditLog).where(AuditLog.resource_type == "abha_search"))).scalar_one()
    assert row.new_value == {"profiles_shown": 2} and row.action == "view"


async def test_a_number_abdm_forgot_to_mask_is_masked_here(desk):
    desk["gateway"].responses = [[{"txnId": "t", "ABHA": [{"index": 1, "ABHANumber": "91-1234-5678-3131"}]}]]
    found = await _post(desk, "/search", mobile=MOBILE, captcha_id="c", captcha_answer="right")
    assert found.json()["profiles"][0]["abha_number"] == "xx-xxxx-xxxx-xx31"


@pytest.mark.parametrize("answer", [
    AbdmRejected(404, {"error": {"code": "ABDM-1114", "message": "User not found"}}, "rid"),
    [{"txnId": "t", "ABHA": []}],
    [],
], ids=["404", "empty-list", "nothing"])
async def test_no_abha_on_the_mobile_is_said_in_nhas_words(desk, answer):
    desk["gateway"].responses = [answer]
    refused = await _post(desk, "/search", mobile=MOBILE, captcha_id="c", captcha_answer="right")
    assert refused.status_code == 404, refused.text
    assert refused.json()["detail"] == {"code": "abha_not_found_for_mobile", "message": NOT_FOUND}
    assert desk["redis"].store == {}


@pytest.mark.parametrize("mobile", ["98765", "98765432101", "98765abcde", "98765-4321", ""])
async def test_an_invalid_mobile_is_never_searched(desk, mobile):
    refused = await _post(desk, "/search", mobile=mobile, captcha_id="c", captcha_answer="right")
    assert refused.status_code == 422 and desk["gateway"].calls == []


async def test_a_mobile_abdm_calls_invalid_is_correctable(desk):
    desk["gateway"].responses = [AbdmRejected(400, {"mobile": "Invalid Mobile Number", "timestamp": "t"}, "rid")]
    refused = await _post(desk, "/search", mobile=MOBILE, captcha_id="c", captcha_answer="right")
    assert refused.status_code == 400
    assert refused.json()["detail"]["message"] == "Please enter a valid mobile number."


async def test_the_search_needs_the_captcha(desk):
    refused = await _post(desk, "/search", mobile=MOBILE, captcha_id="c", captcha_answer="wrong")
    assert refused.status_code == 400 and refused.json()["detail"]["code"] == "captcha_invalid"
    assert desk["gateway"].calls == []


async def test_only_the_registration_desk_looks_up_someone_who_is_not_a_patient(desk):
    desk["caller"].roles[:] = ["doctor"]
    refused = await _search(desk)
    assert refused.status_code == 403 and desk["gateway"].calls == []
    login = await _post(desk, "/login/request-otp", abha_number=ABHA)
    assert login.status_code == 403 and desk["gateway"].calls == []
    assert (await _search(desk, patient_id=desk["pid"])).status_code == 200


# ---------------------------------------------------------------- the OTP


async def test_the_otp_goes_out_for_the_chosen_profile_only(desk):
    session_id = (await _search(desk)).json()["session_id"]
    # Nothing to verify before a profile is chosen.
    early = await _post(desk, "/login/verify-otp", session_id=session_id, otp="123456")
    assert early.status_code == 400, early.text
    unknown = await _post(desk, "/search/request-otp", session_id=session_id, index=7)
    assert unknown.status_code == 400, unknown.text
    assert unknown.json()["detail"]["code"] == "abha_account_not_in_selection"
    assert len(desk["gateway"].calls) == 1

    desk["gateway"].responses = [{"txnId": "otp-1", "message": "sent to ******3210"}]
    sent = await _post(desk, "/search/request-otp", session_id=session_id, index=2)
    assert sent.json() == {"session_id": session_id, "masked_mobile": "sent to ******3210", "resends_remaining": 2}
    _path, body = desk["gateway"].calls[-1]
    assert body["scope"] == ["abha-login", "search-abha", "mobile-verify"]
    assert (body["loginHint"], body["otpSystem"], body["txnId"]) == ("index", "abdm", "search-txn")


async def test_every_further_otp_of_a_search_is_a_resend_and_two_is_the_limit(desk):
    session_id = (await _search(desk)).json()["session_id"]
    desk["gateway"].responses = [{"txnId": f"otp-{n}"} for n in range(5)]
    await _post(desk, "/search/request-otp", session_id=session_id, index=1)
    early = await _post(desk, "/search/request-otp", session_id=session_id, index=2)
    assert early.status_code == 429 and early.json()["detail"]["code"] == "otp_resend_too_soon"
    for index, remaining in ((2, 1), (1, 0)):
        _age(desk, session_id, 61)
        sent = await _post(desk, "/search/request-otp", session_id=session_id, index=index)
        assert sent.json()["resends_remaining"] == remaining, sent.text
        assert desk["gateway"].calls[-1][1]["txnId"] == "search-txn"
    _age(desk, session_id, 600)
    refused = await _post(desk, "/search/request-otp", session_id=session_id, index=1)
    assert refused.status_code == 429
    assert refused.json()["detail"]["message"] == (
        "Maximum OTP resend attempts reached. Please try again after 30 mins")
    # Searching again does not get round the wait, though there is no chart to
    # hold it on, and the store never holds the number itself.
    again = (await _search(desk)).json()["session_id"]
    held = await _post(desk, "/search/request-otp", session_id=again, index=1)
    assert held.status_code == 429 and held.json()["detail"]["code"] == "otp_resend_exhausted"
    assert MOBILE not in json.dumps(desk["redis"].store)


async def test_the_wait_holds_an_abha_number_but_never_an_aadhaar(desk):
    for index, (field, value, held) in enumerate((("abha_number", ABHA, True), ("aadhaar", "999988887777", False))):
        desk["gateway"].responses = [{"txnId": f"{index}-{n}"} for n in range(4)]
        session_id = (await _post(desk, "/login/request-otp", **{field: value})).json()["session_id"]
        for _ in range(otp_session.MAX_RESENDS):
            _age(desk, session_id, 61)
            resent = await _post(desk, "/login/resend-otp", session_id=session_id, **{field: value})
            assert resent.status_code == 200, resent.text
            session_id = resent.json()["session_id"]
        again = await _post(desk, "/login/request-otp", **{field: value})
        assert again.status_code == (429 if held else 200), again.text
    assert not any(value in json.dumps(desk["redis"].store) for value in (ABHA, "999988887777"))


async def test_a_search_belongs_to_the_staff_member_who_made_it(desk):
    session_id = (await _search(desk)).json()["session_id"]
    desk["caller"].id = uuid.uuid4()
    refused = await _post(desk, "/search/request-otp", session_id=session_id, index=1)
    assert refused.status_code == 404 and len(desk["gateway"].calls) == 1


async def test_a_search_for_a_chart_links_the_chosen_profile_to_it(desk):
    session_id = (await _search(desk, patient_id=desk["pid"])).json()["session_id"]
    desk["gateway"].responses = [{"txnId": "otp-1"}, VERIFIED]
    await _post(desk, "/search/request-otp", session_id=session_id, index=1)
    linked = await _post(desk, "/login/verify-otp", session_id=session_id, otp="123456")
    assert linked.status_code == 200, linked.text
    assert linked.json()["linked"] and linked.json()["registration"] is None
    assert desk["gateway"].calls[-1][1]["scope"] == ["abha-login", "mobile-verify"]
    assert (await _reload(desk, desk["pid"])).abha_number == ABHA


# ---------------------------------------------------------------- the proved profile


async def test_the_proved_profile_fills_the_form_and_links_nothing(desk):
    done = await _verified(desk)
    assert done.status_code == 200, done.text
    body = done.json()
    assert (body["linked"], body["next_step"], body["linked_patient_id"]) == (False, "register", None)
    offer = body["registration"]
    ticket = offer.pop("ticket")
    assert offer == {
        "abha_number": ABHA, "abha_address": "meera@sbx", "name": "Meera Joshi", "sex": "female",
        "date_of_birth": "1980-09-03", "year_of_birth": 1980, "mobile": MOBILE, "address": "Ward 4",
        "district": "Pune", "state": "MAHARASHTRA", "state_code": "MH", "pincode": "411015", "photo": None,
        "linked_charts": [], "returning_charts": [],
    }
    # The credential stays on the server, unreadable, and the OTP is spent.
    stored = json.dumps(desk["redis"].store)
    assert "profile-token" not in done.text + stored and "Meera" not in stored and ABHA not in stored
    assert not any(key.startswith("abdm:otp:") for key in desk["redis"].store)
    row = (await desk["db"].execute(select(AuditLog).where(AuditLog.resource_type == "abha_profile"))).scalar_one()
    assert str(row.resource_id) == ticket and row.new_value == {"source": "registration", "charts_shown": []}


async def test_another_profile_than_the_one_chosen_is_never_opened(desk):
    # The patient picked xx-3131; ABDM answers with someone else's ABHA.
    other = {**VERIFIED, "accounts": [{"ABHANumber": "91-1234-5678-4242", "name": "Ravi Joshi"}]}
    refused = await _verified(desk, verified=other)
    assert refused.status_code == 502, refused.text
    assert "Ravi" not in refused.text


async def test_a_wrong_otp_keeps_the_choice(desk):
    session_id = (await _search(desk)).json()["session_id"]
    desk["gateway"].responses = [{"txnId": "otp-1"}, AbdmRejected(400, {"code": "x"}, "rid"), VERIFIED, PROFILE]
    await _post(desk, "/search/request-otp", session_id=session_id, index=1)
    wrong = await _post(desk, "/login/verify-otp", session_id=session_id, otp="000000")
    assert wrong.status_code == 400 and wrong.json()["detail"]["code"] == "otp_rejected"
    right = await _post(desk, "/login/verify-otp", session_id=session_id, otp="123456")
    assert right.json()["next_step"] == "register"


async def test_a_failed_profile_read_still_offers_what_the_otp_proved(desk):
    done = await _verified(desk, profile=AbdmUnavailable("down"))
    assert done.status_code == 200, done.text
    offer = done.json()["registration"]
    assert (offer["abha_number"], offer["name"]) == (ABHA, "Meera Joshi")
    assert offer["date_of_birth"] is None and offer["returning_charts"] == []


@pytest.mark.parametrize(("supplied", "expected"), [
    ("03-09-1980", (date(1980, 9, 3), 1980)), ("1980-09-03", (date(1980, 9, 3), 1980)),
    ("03/09/1980", (date(1980, 9, 3), 1980)), ("1980", (None, 1980)),
    ("31-02-1980", (None, None)), ("80", (None, None)), ("", (None, None)), (None, (None, None)),
])
async def test_dates_of_birth_as_abdm_writes_them(supplied, expected):
    assert registration._birth(supplied) == expected


# ---------------------------------------------------------------- charts that may be theirs


async def test_a_chart_that_already_holds_the_abha_is_shown(desk):
    pid = await _chart(desk, abha_number=ABHA, full_name="Meera J", district="Pune", state_code="MH")
    offer = (await _verified(desk)).json()["registration"]
    [chart] = offer["linked_charts"]
    assert (chart["patient_id"], chart["full_name"], chart["address"]) == (pid, "Meera J", "Pune, Maharashtra")
    assert chart["mobile_masked"].endswith("3210") and MOBILE not in chart["mobile_masked"]
    assert (chart["abha_number"], chart["abha_address"]) == (ABHA, None)
    assert offer["returning_charts"] == []


@pytest.mark.parametrize("chart", [
    {}, {"full_name": "MEERA  joshi"}, {"dob": None, "age_years": datetime.now(UTC).year - 1980},
], ids=["same", "spelling", "age-only"])
async def test_a_returning_patient_is_found_by_mobile_name_gender_and_age(desk, chart):
    pid = await _chart(desk, **chart)
    offer = (await _verified(desk)).json()["registration"]
    assert [c["patient_id"] for c in offer["returning_charts"]] == [pid]


async def test_a_masked_mobile_matches_on_the_digits_it_shows(desk):
    pid = await _chart(desk)
    await _chart(desk, mobile="+919876500000")
    offer = (await _verified(desk, profile={**PROFILE, "mobile": "******3210"})).json()["registration"]
    assert [c["patient_id"] for c in offer["returning_charts"]] == [pid]
    assert offer["mobile"] == "******3210"


@pytest.mark.parametrize("chart", [
    {"full_name": "Meera Kulkarni"}, {"sex": "male"}, {"dob": date(1980, 9, 4)}, {"mobile": "+919876543211"},
    {"mobile": None}, {"abha_number": "91999999999999"}, {"dob": None, "age_years": 20},
    {"deleted_at": datetime.now(UTC)},
], ids=["name", "sex", "dob", "mobile", "no-mobile", "another-abha", "age", "deleted"])
async def test_one_difference_makes_it_another_person(desk, chart):
    await _chart(desk, **chart)
    offer = (await _verified(desk)).json()["registration"]
    assert offer["returning_charts"] == [] and offer["linked_charts"] == []


async def test_other_hospitals_charts_are_never_shown(desk):
    elsewhere = Facility(id=uuid.uuid4(), name="Elsewhere", code="ELSE1", state_code="MH")
    desk["db"].add(elsewhere)
    await desk["db"].flush()
    await _chart(desk, facility_id=elsewhere.id)
    offer = (await _verified(desk)).json()["registration"]
    assert offer["returning_charts"] == [] and offer["linked_charts"] == []


# ---------------------------------------------------------------- linking after registration


async def test_the_registered_patient_is_linked_once(desk):
    ticket = (await _verified(desk)).json()["registration"]["ticket"]
    pid = await _chart(desk)
    linked = await _post(desk, "/registration/link", key="link-1", ticket=ticket, patient_id=pid)
    assert linked.status_code == 200, linked.text
    assert linked.json()["linked_patient_id"] == pid and linked.json()["has_nha_card"] is True
    assert "profile-token" not in linked.text
    patient = await _reload(desk, pid)
    assert (patient.abha_number, patient.abha_address) == (ABHA, "meera@sbx")
    assert patient.identity_status == "verified" and patient.abha_profile_token_encrypted
    row = (await desk["db"].execute(select(AuditLog).where(
        AuditLog.resource_type == "patients", AuditLog.patient_id == uuid.UUID(pid)))).scalars().all()[-1]
    assert row.new_value["abha_verification"] == ticket
    assert ABHA not in json.dumps(row.new_value) and "Meera" not in json.dumps(row.new_value)

    # The response was lost and the desk pressed the button again.
    again = await _post(desk, "/registration/link", key="link-1", ticket=ticket, patient_id=pid)
    assert again.status_code == 200 and again.json() == linked.json()
    spent = await _post(desk, "/registration/link", key="link-2", ticket=ticket, patient_id=pid)
    assert spent.status_code == 404 and spent.json()["detail"]["code"] == "abha_verification_expired"


@pytest.mark.parametrize(("chart", "fields"), [
    ({"full_name": "Meera Kulkarni"}, ["name"]),
    ({"sex": "male", "dob": date(1981, 9, 3)}, ["sex", "date_of_birth"]),
])
async def test_a_chart_that_differs_is_not_linked(desk, chart, fields):
    ticket = (await _verified(desk)).json()["registration"]["ticket"]
    pid = await _chart(desk, **chart)
    refused = await _post(desk, "/registration/link", key="k", ticket=ticket, patient_id=pid)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"]["code"] == "abha_details_differ"
    assert refused.json()["detail"]["fields"] == fields
    assert (await _reload(desk, pid)).abha_number is None
    # The desk corrects the chart and tries again with the same proof.
    patient = await _reload(desk, pid)
    patient.full_name, patient.sex, patient.dob = "Meera Joshi", "female", date(1980, 9, 3)
    await desk["db"].commit()
    assert (await _post(desk, "/registration/link", key="k", ticket=ticket, patient_id=pid)).status_code == 200


async def test_a_chart_with_another_abha_keeps_it(desk):
    ticket = (await _verified(desk)).json()["registration"]["ticket"]
    pid = await _chart(desk, abha_number="91999999999999")
    refused = await _post(desk, "/registration/link", key="k", ticket=ticket, patient_id=pid)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "patient_has_another_abha"
    assert (await _reload(desk, pid)).abha_number == "91999999999999"


async def test_an_abha_linked_to_one_chart_is_not_linked_to_a_second(desk):
    await _chart(desk, abha_number=ABHA)
    ticket = (await _verified(desk)).json()["registration"]["ticket"]
    pid = await _chart(desk)
    refused = await _post(desk, "/registration/link", key="k", ticket=ticket, patient_id=pid)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "duplicate_abha"
    assert (await _reload(desk, pid)).abha_number is None


async def test_the_proof_works_only_for_who_obtained_it_and_where(desk):
    ticket = (await _verified(desk)).json()["registration"]["ticket"]
    pid = await _chart(desk)
    colleague = User(id=uuid.uuid4(), facility_id=desk["fid"], keycloak_sub="sub-colleague",
                     username="colleague", full_name="Other Desk", is_active=True)
    elsewhere = Facility(id=uuid.uuid4(), name="Elsewhere", code="ELSE1", state_code="MH")
    desk["db"].add_all([colleague, elsewhere])
    await desk["db"].commit()
    colleague_id = colleague.id
    foreign = await _chart(desk, facility_id=elsewhere.id)
    refused = await _post(desk, "/registration/link", key="k1", ticket=ticket, patient_id=foreign)
    assert refused.status_code == 404 and refused.json()["detail"]["code"] == "patient_not_found"

    mine = desk["caller"].id
    desk["caller"].id = colleague_id
    refused = await _post(desk, "/registration/link", key="k2", ticket=ticket, patient_id=pid)
    assert refused.status_code == 404 and refused.json()["detail"]["code"] == "abha_verification_expired"
    desk["caller"].id = mine
    assert (await _post(desk, "/registration/link", key="k3", ticket=ticket, patient_id=pid)).status_code == 200


async def test_the_mask_check():
    assert service._fits_mask("xx-xxxx-xxxx-3131", "91123456783131")
    assert not service._fits_mask("xx-xxxx-xxxx-3131", "91123456784242")
    assert not service._fits_mask("xx-3131", "91123456783131")
