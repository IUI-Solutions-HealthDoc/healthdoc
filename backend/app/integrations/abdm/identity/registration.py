"""An ABHA proved by OTP before the person has a chart here.

NHA's M1 cases VRFY_ABHA_305, 306, 308 and 404 and CRT_ABHA_116: the verified
profile fills the registration form, a chart that already holds this ABHA is
shown beside it, and a returning patient is found by mobile, name, gender and
age so that no second chart is made for them.

Between the OTP and the saved registration the profile lives in Redis under a
ticket, encrypted as a whole, because it carries ABDM's profile credential. The
ticket works for the staff member and facility that obtained it, once, for half
an hour, which is also as long as ABDM keeps the credential alive.
"""

from __future__ import annotations

import base64
import json
import re
import unicodedata
import uuid
from dataclasses import asdict, dataclass
from datetime import date

from pydantic import BaseModel
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.redis import get_redis
from app.common.security import decrypt_pii, encrypt_pii
from app.integrations.abdm.identity.service import AbdmIdentityError, AbhaIssued, AbhaProfileView
from app.patients.models import Patient
from app.patients.service import mask_mobile
from app.platform.geo import STATE_NAMES

TICKET_TTL_SECONDS = 30 * 60

#: ABDM's "U" is left out: unknown is not a gender to match on or to fill in.
_SEX = {"M": "male", "F": "female", "O": "other", "T": "other"}


def _state_key(name: str) -> str:
    return " ".join(name.casefold().replace("&", " and ").split())


_STATE_CODES = {_state_key(name): code for code, name in STATE_NAMES.items()}


@dataclass(frozen=True)
class VerifiedAbha:
    """What the ticket stands for."""

    facility_id: str
    verified_by: str
    abha_number: str | None
    abha_address: str | None
    name: str | None
    sex: str | None
    date_of_birth: str | None
    year_of_birth: int | None
    mobile: str | None
    token: str | None
    token_kind: str


class ChartOut(BaseModel):
    """A chart at this facility, for the desk to compare with the ABHA."""

    patient_id: uuid.UUID
    uhid: str | None
    thid: str | None
    full_name: str
    sex: str | None
    dob: date | None
    age_years: int | None
    mobile_masked: str | None
    address: str | None
    abha_number: str | None
    abha_address: str | None


class RegistrationOffer(BaseModel):
    ticket: uuid.UUID
    abha_number: str | None
    abha_address: str | None
    name: str | None
    sex: str | None
    #: Null when the ABHA holds only a year, which is then in year_of_birth.
    date_of_birth: date | None
    year_of_birth: int | None
    #: Ten digits, or as ABDM masks it. Only ten digits may fill the form.
    mobile: str | None
    address: str | None
    district: str | None
    state: str | None
    state_code: str | None
    pincode: str | None
    photo: str | None
    #: VRFY_ABHA_308: charts that already hold this ABHA.
    linked_charts: list[ChartOut]
    #: CRT_ABHA_116: charts without an ABHA that match on every point.
    returning_charts: list[ChartOut]


class TicketNotFound(Exception):
    """Expired, spent, someone else's, or never issued. Which one is not told."""


def _birth(value: str | None) -> tuple[date | None, int | None]:
    """ABDM writes 14-02-1990, 1990-02-14 or 14/02/1990, or a year alone."""
    parts = re.split(r"[-/]", (value or "").strip())
    if not all(part.isdigit() for part in parts):
        return None, None
    if len(parts) == 1:
        return None, int(parts[0]) if len(parts[0]) == 4 else None
    if len(parts) != 3:
        return None, None
    year, month, day = parts if len(parts[0]) == 4 else reversed(parts)
    try:
        born = date(int(year), int(month), int(day))
    except ValueError:
        return None, None
    return born, born.year


def _national_mobile(value: str | None) -> str | None:
    digits = re.sub(r"\D", "", value or "")
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    return digits if len(digits) == 10 else None


def _name_key(name: str) -> str:
    """Letters and vowel signs only: "R. Kumar" and "R Kumar" are one name."""
    return "".join(ch for ch in name.casefold() if unicodedata.category(ch)[0] in "LM")


def _mobile_match(mobile: str | None):
    """The chart mobiles that can be this ABHA's: equal, or with the same
    visible end when ABDM masks the number. None when too little is visible."""
    number = _national_mobile(mobile)
    if number:
        return Patient.mobile == f"+91{number}"
    end = re.search(r"\d+$", (mobile or "").strip())
    return Patient.mobile.like(f"%{end.group()}") if end and len(end.group()) >= 4 else None


def _born_in(patient: Patient) -> int | None:
    if patient.dob is not None:
        return patient.dob.year
    if patient.age_years is None or patient.created_at is None:
        return None
    return patient.created_at.year - patient.age_years


def differences(patient: Patient, abha: VerifiedAbha) -> list[str]:
    """Which of name, sex and birth the chart and the ABHA disagree on.

    A date is compared as a date only when both sides have one. An age was true
    on the day it was given, so it fixes the birth year to within one.
    """
    found = []
    if abha.name and _name_key(patient.full_name) != _name_key(abha.name):
        found.append("name")
    if abha.sex and patient.sex != abha.sex:
        found.append("sex")
    if abha.date_of_birth and patient.dob is not None:
        if patient.dob.isoformat() != abha.date_of_birth:
            found.append("date_of_birth")
    elif abha.year_of_birth is not None:
        year = _born_in(patient)
        if year is None or abs(year - abha.year_of_birth) > (0 if patient.dob else 1):
            found.append("date_of_birth")
    return found


def holds(patient: Patient, abha: VerifiedAbha) -> bool:
    return bool(
        (abha.abha_number and patient.abha_number == abha.abha_number)
        or (abha.abha_address and patient.abha_address == abha.abha_address)
    )


def holds_another(patient: Patient, abha: VerifiedAbha) -> bool:
    """One ABHA per Beneficiary ID. An address alone settles it only when ABDM
    did not disclose the number behind it."""
    if abha.abha_number:
        return patient.abha_number is not None and patient.abha_number != abha.abha_number
    return patient.abha_address is not None and patient.abha_address != abha.abha_address


async def _charts(
    db: AsyncSession, facility_id: uuid.UUID, abha: VerifiedAbha
) -> tuple[list[Patient], list[Patient]]:
    live = (
        Patient.facility_id == facility_id,
        Patient.deleted_at.is_(None),
        Patient.merged_into_patient_id.is_(None),
    )
    identity = [
        column == value
        for column, value in (
            (Patient.abha_number, abha.abha_number), (Patient.abha_address, abha.abha_address),
        )
        if value
    ]
    linked = list((await db.execute(select(Patient).where(*live, or_(*identity)))).scalars())
    same_mobile = _mobile_match(abha.mobile)
    if linked or same_mobile is None or not (abha.name and abha.sex and abha.year_of_birth):
        # CRT_ABHA_116 matches on all of mobile, name, gender and age. With one
        # missing the desk searches by hand; a guess could join two people.
        return linked, []
    candidates = (
        await db.execute(select(Patient).where(*live, Patient.sex == abha.sex, same_mobile))
    ).scalars()
    return [], [
        patient
        for patient in candidates
        if not differences(patient, abha) and not holds_another(patient, abha)
    ]


def _chart_out(patient: Patient) -> ChartOut:
    address = [
        patient.address_line, patient.village_town, patient.district,
        STATE_NAMES.get(patient.state_code or ""), patient.pincode,
    ]
    return ChartOut(
        patient_id=patient.id,
        uhid=patient.uhid,
        thid=patient.thid,
        full_name=patient.full_name,
        sex=patient.sex,
        dob=patient.dob,
        age_years=patient.age_years,
        mobile_masked=mask_mobile(patient.mobile),
        address=", ".join(part for part in address if part) or None,
        abha_number=patient.abha_number,
        abha_address=patient.abha_address,
    )


def _key(ticket: str) -> str:
    return f"abdm:verified-abha:{ticket}"


async def offer(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    verified_by: uuid.UUID,
    issued: AbhaIssued,
    view: AbhaProfileView | None,
) -> RegistrationOffer:
    """Keep the proved ABHA under a new ticket and describe it for the form."""
    number = issued.abha_number.replace("-", "").strip() or None
    shown = re.sub(r"\D", "", (view.abha_number if view else None) or "")
    if number and len(shown) == 14 and shown != number:
        raise AbdmIdentityError("abdm_bad_response", "ABDM returned the profile of another ABHA")
    born, year = _birth((view.date_of_birth if view else None) or issued.date_of_birth)
    gender = (view.gender if view else None) or issued.gender
    abha = VerifiedAbha(
        facility_id=str(facility_id),
        verified_by=str(verified_by),
        abha_number=number or (shown if len(shown) == 14 else None),
        abha_address=issued.abha_address or (view.abha_address if view else None),
        name=(view.name if view else None) or issued.name,
        sex=_SEX.get((gender or "").strip().upper()[:1]),
        date_of_birth=born.isoformat() if born else None,
        year_of_birth=year,
        mobile=view.mobile if view else None,
        token=issued.linking_token,
        token_kind=issued.token_kind,
    )
    if not abha.abha_number and not abha.abha_address:
        raise AbdmIdentityError("abdm_bad_response", "ABDM verified no ABHA number or address")
    ticket = uuid.uuid4()
    linked, returning = await _charts(db, facility_id, abha)
    sealed = encrypt_pii(json.dumps(asdict(abha)), associated_data=ticket.bytes)
    await get_redis().set(
        _key(str(ticket)), base64.b64encode(sealed).decode(), ex=TICKET_TTL_SECONDS
    )
    pincode = (view.pincode if view else None) or ""
    state = view.state if view else None
    return RegistrationOffer(
        ticket=ticket,
        abha_number=abha.abha_number,
        abha_address=abha.abha_address,
        name=abha.name,
        sex=abha.sex,
        date_of_birth=born,
        year_of_birth=year,
        mobile=_national_mobile(abha.mobile) or abha.mobile,
        address=view.address if view else None,
        district=view.district if view else None,
        state=state,
        state_code=_STATE_CODES.get(_state_key(state)) if state else None,
        pincode=pincode if re.fullmatch(r"\d{6}", pincode) else None,
        photo=view.photo if view else None,
        linked_charts=[_chart_out(patient) for patient in linked],
        returning_charts=[_chart_out(patient) for patient in returning],
    )


async def redeem(ticket: uuid.UUID, *, facility_id: uuid.UUID, staff_id: uuid.UUID) -> VerifiedAbha:
    """Read a ticket. It is spent only by `finish`, once the link is saved."""
    raw = await get_redis().get(_key(str(ticket)))
    if raw is None:
        raise TicketNotFound
    abha = VerifiedAbha(**json.loads(decrypt_pii(base64.b64decode(raw), associated_data=ticket.bytes)))
    if abha.facility_id != str(facility_id) or abha.verified_by != str(staff_id):
        raise TicketNotFound
    return abha


async def finish(ticket: uuid.UUID) -> None:
    await get_redis().delete(_key(str(ticket)))
