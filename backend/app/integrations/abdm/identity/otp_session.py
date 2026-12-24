"""Short-lived state for ABDM's two-legged OTP flows (M1).

WHY THIS EXISTS

Every ABHA identity flow — Aadhaar enrolment, mobile verification, login — is
two calls, not one. The first returns a transaction id; the second presents that
id together with the OTP the patient just received. Something has to hold the
link between those two calls, and where it lives is a privacy decision rather
than a storage one.

WHAT IS DELIBERATELY NOT STORED

The Aadhaar number. Not encrypted, not hashed, not "temporarily". It is sent to
the gateway in the first leg and never persisted here, because the second leg
does not need it — ABDM's transaction id already stands for the identity being
enrolled. Keeping a copy would create Aadhaar-linked personal data at rest for
the sole purpose of avoiding a lookup we do not have to do.

`patients.abha_number` and the encrypted linking token remain the durable
record, written only after a flow completes. This module holds nothing that
outlives an OTP.

WHY REDIS RATHER THAN POSTGRES

An OTP is valid for minutes. A Postgres row would outlive it, would need a
reaper nobody writes, and would put Aadhaar-adjacent state into the backup set —
into the very dumps the production rehearsal copies around. Redis with a TTL
expires the state whether or not any code remembers to.

The trade is honest and worth stating: a Redis restart mid-registration loses
in-flight transactions and the patient must request a new OTP. That is a
recoverable inconvenience. The alternative — durable Aadhaar-linked rows — is
not recoverable once written into a backup.

FACILITY SCOPE IS PART OF THE KEY'S PAYLOAD, NOT ADVISORY

A transaction created at one facility must not be completable from another.
`load()` takes the caller's facility and refuses a mismatch, because an ABDM
transaction id is a bearer-ish value: anyone holding it could otherwise finish
someone else's enrolment and attach an ABHA to a patient record they do not own.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import asdict, dataclass, fields, replace
from datetime import UTC, datetime, timedelta
from enum import Enum

from app.common.redis import get_redis

#: ABDM OTPs are short-lived; this is the ceiling on how long our half of the
#: exchange stays valid. Deliberately a little longer than the gateway's own
#: window so the patient sees ABDM's "OTP expired" rather than our "unknown
#: transaction", which is the more actionable message.
OTP_SESSION_TTL_SECONDS = 15 * 60

_KEY_PREFIX = "abdm:otp"


class OtpPurpose(str, Enum):
    """What the OTP is being used for.

    Carried through the exchange and checked on completion so a transaction
    started for one purpose cannot be spent on another — the second leg of an
    enrolment and the second leg of a login are otherwise the same shape.
    """

    #: Create a new ABHA from an Aadhaar number.
    ENROL_BY_AADHAAR = "enrol_by_aadhaar"
    #: Attach/verify a mobile number on a newly created ABHA.
    VERIFY_MOBILE = "verify_mobile"
    #: Authenticate an EXISTING ABHA the patient already holds.
    LOGIN_BY_ABHA = "login_by_abha"
    #: Enrol with a driving licence after a mobile OTP (dl-flow).
    ENROL_BY_DOCUMENT = "enrol_by_document"


class OtpSessionNotFound(Exception):
    """Expired, already spent, or never existed.

    One exception for all three on purpose: distinguishing them would tell a
    caller whether a transaction id was ever real, which is a probe.
    """


class OtpSessionMismatch(Exception):
    """The session exists but does not belong to this caller or this purpose."""


#: NHA's M1 cases (CRT_ABHA_106/109, VRFY_ABHA_305/405) fix both numbers: Resend
#: opens 60 seconds after an OTP, and an attempt may resend twice.
RESEND_COOLDOWN_SECONDS = 60
MAX_RESENDS = 2
#: The same cases tell the desk to "try again after 30 mins". That has to be
#: true: without a hold, "Start again" would send a fresh OTP the next second.
RESEND_BLOCK_SECONDS = 30 * 60
#: NHA's wording, shown as is.
RESEND_LIMIT_MESSAGE = "Maximum OTP resend attempts reached. Please try again after 30 mins"


class OtpResendTooSoon(Exception):
    """Cooldown has not elapsed since the last OTP for this exchange was sent."""

    def __init__(self, retry_after_seconds: int) -> None:
        super().__init__(retry_after_seconds)
        self.retry_after_seconds = retry_after_seconds


class OtpResendExhausted(Exception):
    """This exchange has already been resent MAX_RESENDS times.

    No OTP of this kind goes out for this patient until the hold ends.
    """

    def __init__(self, retry_after_seconds: int = RESEND_BLOCK_SECONDS) -> None:
        super().__init__(retry_after_seconds)
        self.retry_after_seconds = retry_after_seconds


@dataclass(frozen=True)
class OtpSession:
    """Our half of an in-flight OTP exchange.

    Note what is absent: no Aadhaar number, no mobile number, no OTP. The OTP is
    never seen by us at all — the patient types it and it goes straight back to
    the gateway.
    """

    #: Our id, handed to the client. Not ABDM's — see abdm_txn_id.
    session_id: str
    #: ABDM's transaction id from the first leg. The second leg needs it.
    abdm_txn_id: str
    purpose: OtpPurpose
    facility_id: str
    #: Who started it, so the completion is attributable to the same staff
    #: member — the same rule as created_by everywhere else in this codebase.
    started_by: str
    #: Set for flows attaching an ABHA to an existing patient; None while
    #: enrolling someone who has no record yet.
    patient_id: str | None
    created_at: str
    #: Which identifier the first leg was keyed on ("abha-number", "aadhaar",
    #: "mobile"). The second leg must quote the same scope back to ABDM, so it
    #: is remembered here rather than re-derived from client input. None for
    #: sessions written before this field existed, which behave as before.
    login_hint: str | None = None
    #: ABDM otpSystem of the first leg ("abdm" or "aadhaar"); an ABHA address
    #: may use either and the verify leg must quote the matching scope.
    otp_system: str | None = None
    #: How many fresh gateway transactions this desk attempt has already used.
    resends: int = 0
    #: Official ABHA enrolment grant identifiers only — never Aadhaar or OTP.
    consent_code: str | None = None
    consent_version: str | None = None
    consent_language: str | None = None
    consent_granted_at: str | None = None
    #: Enrolment continuation inside the same ABDM transaction.
    #: enrol_otp → mobile_pending → mobile_otp → address_pending.
    #: Login account selection uses stage "account_select".
    stage: str | None = None
    #: Short-lived ABDM selection credential. Never returned to the browser.
    selection_token: str | None = None
    #: ABHA numbers ABDM returned for this OTP. The desk must choose one.
    account_choices: list[str] | None = None
    #: ABHA addresses ABDM offered for this enrolment. One of these is taken as
    #: ABDM wrote it; only an address the desk typed is held to NHA's rules.
    suggested_addresses: list[str] | None = None
    #: Who the 30-minute hold applies to while there is no chart to key it on:
    #: a keyed digest, never the number, and never set for an Aadhaar number.
    hold_subject: str | None = None
    #: "Find ABHA" only. ABDM sends every OTP of a search against the search's
    #: own transaction, so it outlives the transaction of each OTP.
    search_txn_id: str | None = None
    #: The masked profiles that search returned: {"index", "abha_number"}.
    search_profiles: list[dict] | None = None
    chosen_index: int | None = None

    def to_json(self) -> str:
        return json.dumps(asdict(self) | {"purpose": self.purpose.value})

    @classmethod
    def from_json(cls, raw: str) -> OtpSession:
        data = json.loads(raw)
        data["purpose"] = OtpPurpose(data["purpose"])
        allowed = {field.name for field in fields(cls)}
        return cls(**{key: value for key, value in data.items() if key in allowed})

    def resend_allowed(self, *, now: datetime | None = None) -> None:
        """Refuse a resend that is too soon or one too many; return otherwise."""
        if self.resends >= MAX_RESENDS:
            raise OtpResendExhausted
        elapsed = ((now or datetime.now(UTC)) - datetime.fromisoformat(self.created_at)).total_seconds()
        if elapsed < RESEND_COOLDOWN_SECONDS:
            raise OtpResendTooSoon(int(RESEND_COOLDOWN_SECONDS - elapsed) or 1)


def _key(session_id: str) -> str:
    return f"{_KEY_PREFIX}:{session_id}"


async def start(
    *,
    abdm_txn_id: str,
    purpose: OtpPurpose,
    facility_id: str,
    started_by: str,
    patient_id: str | None = None,
    login_hint: str | None = None,
    otp_system: str | None = None,
    resends: int = 0,
    consent_code: str | None = None,
    consent_version: str | None = None,
    consent_language: str | None = None,
    consent_granted_at: str | None = None,
    stage: str | None = None,
    selection_token: str | None = None,
    account_choices: list[str] | None = None,
    hold_subject: str | None = None,
    search_txn_id: str | None = None,
    search_profiles: list[dict] | None = None,
) -> OtpSession:
    """Record the first leg and return the session the client will quote back.

    The client never sees `abdm_txn_id`. It gets our `session_id` instead, so a
    gateway transaction id is not handed to a browser where it could be replayed
    against ABDM directly.
    """
    session = OtpSession(
        session_id=str(uuid.uuid4()),
        abdm_txn_id=abdm_txn_id,
        purpose=purpose,
        facility_id=str(facility_id),
        started_by=str(started_by),
        patient_id=str(patient_id) if patient_id else None,
        created_at=datetime.now(UTC).isoformat(),
        login_hint=login_hint,
        otp_system=otp_system,
        resends=resends,
        consent_code=consent_code,
        consent_version=consent_version,
        consent_language=consent_language,
        consent_granted_at=consent_granted_at,
        stage=stage,
        selection_token=selection_token,
        account_choices=account_choices,
        hold_subject=hold_subject,
        search_txn_id=search_txn_id,
        search_profiles=search_profiles,
    )
    await save(session)
    return session


async def save(session: OtpSession) -> None:
    """Write a mutated frozen session back. Resets the OTP TTL on purpose: a
    continuation step should not inherit a nearly-expired first-leg clock."""
    await get_redis().set(_key(session.session_id), session.to_json(), ex=OTP_SESSION_TTL_SECONDS)


def with_updates(session: OtpSession, **changes: object) -> OtpSession:
    return replace(session, **changes)


def _hold_key(facility_id: str, who: str, purpose: OtpPurpose, method: str | None) -> str:
    # `who` is the patient, or OtpSession.hold_subject before there is one.
    # Never the Aadhaar, ABHA or mobile number itself.
    return f"{_KEY_PREFIX}-hold:{facility_id}:{who}:{purpose.value}:{method or 'abha-number'}"


async def hold_further_otps(session: OtpSession, method: str | None = None) -> None:
    """Start the 30-minute hold once an attempt has sent its last OTP."""
    who = session.patient_id or session.hold_subject
    if session.resends < MAX_RESENDS or not who:
        return
    until = datetime.now(UTC) + timedelta(seconds=RESEND_BLOCK_SECONDS)
    await get_redis().set(
        _hold_key(session.facility_id, who, session.purpose, method or session.login_hint),
        until.isoformat(),
        ex=RESEND_BLOCK_SECONDS,
    )


async def refuse_if_held(
    *,
    facility_id: str,
    patient_id: str | None,
    purpose: OtpPurpose,
    method: str,
    hold_subject: str | None = None,
) -> None:
    """Refuse a new OTP while the hold runs. Other methods stay open to the desk."""
    who = patient_id or hold_subject
    if not who:
        return
    until = await get_redis().get(_hold_key(str(facility_id), str(who), purpose, method))
    if until is None:
        return
    remaining = (datetime.fromisoformat(until) - datetime.now(UTC)).total_seconds()
    if remaining > 0:
        raise OtpResendExhausted(int(remaining) or 1)


async def release_hold(session: OtpSession, method: str | None = None) -> None:
    """The last OTP worked, so there is nothing left to hold back."""
    who = session.patient_id or session.hold_subject
    if who:
        await get_redis().delete(
            _hold_key(session.facility_id, who, session.purpose, method or session.login_hint)
        )


async def load(session_id: str, *, facility_id: str, purpose: OtpPurpose) -> OtpSession:
    """Fetch a session for its second leg, or refuse.

    Does NOT delete. Verification can legitimately fail on a wrong OTP and the
    patient should get another attempt within the same transaction; ABDM counts
    those attempts itself. `finish()` is what consumes the session.
    """
    raw = await get_redis().get(_key(session_id))
    if raw is None:
        raise OtpSessionNotFound

    session = OtpSession.from_json(raw)
    if session.facility_id != str(facility_id) or session.purpose is not purpose:
        # Same refusal for both, and the same one as "not found" would give a
        # timing-blind caller: a transaction started elsewhere must not be
        # distinguishable from one that never existed.
        raise OtpSessionMismatch
    return session


async def finish(session_id: str) -> None:
    """Consume the session once its flow has completed.

    Called after a SUCCESSFUL verification, never after a failed one. Deleting
    on failure would turn a mistyped digit into "start the whole thing again".
    """
    await get_redis().delete(_key(session_id))
