"""Patient request/response schemas — POST /patients (§4.4)."""
from __future__ import annotations

import re
import uuid
from datetime import date, datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.common.business_date import latest_date_anywhere
from app.common.enums import Sex
from app.common.given_reason import OptionalReason
from app.platform.geo import normalize_state_code


def _normalise_aadhaar(value: str | None) -> str | None:
    """Return the 12 digits accepted by the blind-index function.

    Formatting spaces and hyphens are harmless and common on paper forms. Any
    other character, or a non-12-digit value, is rejected by Pydantic so it
    cannot become the ValueError/HTTP 500 found by authenticated ZAP.
    """
    if value is None:
        return None
    if any(not (character.isdigit() or character in " -") for character in value):
        raise ValueError("aadhaar_number may contain only digits, spaces and hyphens")
    digits = "".join(character for character in value if character.isdigit())
    if len(digits) != 12:
        raise ValueError("aadhaar_number must contain exactly 12 digits")
    return digits


def _normalise_mobile(value: str | None) -> str | None:
    """Return a mobile as +91XXXXXXXXXX, or reject it.

    The field had NO validation at all, so a patient could be registered with
    a mobile of "00", "abc" or "!!!" — reported by manual testing, and worse
    than cosmetic: a mobile is how a hospital reaches a patient about a
    critical result, and an unreachable number discovered at that moment is
    the whole cost of not checking here.

    THE +91 IS ADDED, NOT DEMANDED. Front-desk staff type the ten digits they
    read off a form; requiring a country code is a rule the counter will lose
    to every time. Spaces, hyphens and a leading 0 or +91 are all accepted and
    normalised away, so one stored format comes out of many typed ones.

    What is NOT accepted: anything that is not an Indian mobile. The first
    digit must be 6-9 — Indian mobile numbering does not issue below that, so
    "0000000000" and "1234567890" are not numbers anyone can be called on.
    """
    if value is None:
        return None
    raw = value.strip()
    if not raw:
        return None

    if any(ch not in "0123456789+- " for ch in raw):
        raise ValueError(
            "mobile may contain only digits, spaces, hyphens and a leading +"
        )

    digits = "".join(ch for ch in raw if ch.isdigit())
    # Strip the country code or a trunk prefix if the caller supplied one.
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]

    if len(digits) != 10:
        raise ValueError("mobile must be a 10-digit Indian mobile number")
    if digits[0] not in "6789":
        raise ValueError("an Indian mobile number starts with 6, 7, 8 or 9")
    return f"+91{digits}"


def mobile_in_search(term: str) -> str | None:
    """The mobile number a search box holds, in the stored form, or None when it holds something else."""
    try:
        return _normalise_mobile(term)
    except ValueError:
        return None


def _normalise_abha(value: str | None) -> str | None:
    if value is None:
        return None
    raw = value.strip()
    if not raw:
        return None
    if any(not (character.isdigit() or character in " -") for character in raw):
        raise ValueError("abha_number may contain only digits, spaces and hyphens")
    digits = "".join(character for character in raw if character.isdigit())
    if len(digits) != 14:
        raise ValueError("abha_number must contain exactly 14 digits")
    return digits


_UHID_SHAPE = re.compile(r"^IN-[A-Z]{2}-[A-Z0-9_]{1,20}-\d{4}-\d{6,}-\d$")
_THID_SHAPE = re.compile(r"^TH-[A-Z0-9_]{1,20}-\d{6}-\d{4,}$")
#: Numbers a hospital gave out before it moved to HealthDoc and that its
#: patients still carry on paper (SHL-0001431, SHR-0003248/2). They have no
#: check digit, so only the shape can be tested; the lookup decides the rest.
_OLDER_NUMBER_SHAPE = re.compile(r"^[A-Z]{2,8}-\d{4,12}(?:/\d{1,3})?$")


def _normalise_uhid(value: str | None) -> str | None:
    if value is None:
        return None
    normalised = value.strip().upper()
    if not normalised:
        return None
    if _THID_SHAPE.fullmatch(normalised) or _OLDER_NUMBER_SHAPE.fullmatch(normalised):
        return normalised
    if not _UHID_SHAPE.fullmatch(normalised):
        raise ValueError("enter the full number from the patient's card, for example IN-UP-CITYHOSP-2026-000014-1 or SHL-0001431")
    # Local import avoids making schemas and service import each other while
    # still applying the same check-digit algorithm used by the generator.
    from app.patients.service import validate_uhid

    if not validate_uhid(normalised):
        raise ValueError("the last digit doesn't match the rest of the number. Check it against the patient's card")
    return normalised



def _validate_full_name(value: str | None) -> str | None:
    """A person's name, not a free-text field.

    Reported: full names containing digits were accepted and saved. A name is
    matched against government identity documents during ABHA linking and
    printed on discharge paperwork, so "Ram7" is not a harmless typo — it is a
    record that will fail to match later, at a point where nobody remembers
    typing it.

    Deliberately permissive about SHAPE while strict about digits: apostrophes,
    hyphens, full stops and non-Latin scripts are all real in Indian names, and
    a stricter pattern would reject more real patients than bad data. Digits
    and the characters used in injection payloads are what this refuses.
    """
    if value is None:
        return None
    name = " ".join(value.split())
    if not name:
        raise ValueError("full_name is required")
    if any(ch.isdigit() for ch in name):
        raise ValueError("full_name may not contain digits")
    if any(ch in "<>{}[]|\\^~`@#$%*_=+;" for ch in name):
        raise ValueError("full_name contains characters that are not part of a name")
    return name


def _validate_guardian_name(value: str | None) -> str | None:
    """Same rule as the patient's own name (QA 10 Oct 2026: "12345 <script>"
    was saved as a guardian name and printed on the patient card)."""
    if value is None or not value.strip():
        return None
    try:
        return _validate_full_name(value)
    except ValueError as exc:
        raise ValueError(str(exc).replace("full_name", "guardian_name")) from None


def _validate_guardian_relationship(value: str | None) -> str | None:
    """Letters and spaces: "Father", "Legal guardian". It is printed on the
    patient card and on consent forms next to the guardian's name."""
    if value is None or not value.strip():
        return None
    try:
        relationship = _validate_full_name(value)
    except ValueError as exc:
        raise ValueError(str(exc).replace("full_name", "guardian_relationship")) from None
    if len(relationship) > 50:
        raise ValueError("guardian_relationship must be at most 50 characters")
    return relationship


def _validate_pincode(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    pincode = value.strip()
    if not re.fullmatch(r"[1-9][0-9]{5}", pincode):
        raise ValueError("pincode must be six digits and cannot start with 0")
    return pincode


def _validate_state_code(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    return normalize_state_code(value)


def _validate_address_part(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    return value.strip()


ADULT_AGE_YEARS = 18
MAX_AGE_YEARS = 130

AddressLine = Annotated[str, Field(max_length=300)]
PlaceName = Annotated[str, Field(max_length=100)]


def _age_on(dob: date, today: date) -> int:
    return (today.year - dob.year) - ((today.month, today.day) < (dob.month, dob.day))


class PatientCreate(BaseModel):
    full_name: str
    sex: Sex
    dob: date | None = None
    age_years: int | None = None
    is_estimated_age: bool | None = None
    mobile: str | None = None
    abha_number: str | None = None
    aadhaar_number: str | None = None
    guardian_name: str | None = None
    guardian_relationship: str | None = None
    address_line: AddressLine | None = None
    village_town: PlaceName | None = None
    district: PlaceName | None = None
    state_code: str | None = None
    pincode: str | None = None

    _validate_aadhaar = field_validator("aadhaar_number")(_normalise_aadhaar)
    _validate_mobile = field_validator("mobile")(_normalise_mobile)
    _validate_abha = field_validator("abha_number")(_normalise_abha)
    _validate_name = field_validator("full_name")(_validate_full_name)
    _validate_guardian = field_validator("guardian_name")(_validate_guardian_name)
    _validate_relationship = field_validator("guardian_relationship")(_validate_guardian_relationship)
    _validate_pin = field_validator("pincode")(_validate_pincode)
    _validate_state = field_validator("state_code")(_validate_state_code)
    _validate_address = field_validator("address_line", "village_town", "district")(_validate_address_part)
    # The receptionist has seen the possible-duplicate warning and confirmed
    # this is a different person with the same name, age and mobile.
    confirm_not_duplicate: bool = False

    @model_validator(mode="after")
    def _dob_or_age_required(self) -> PatientCreate:
        if (self.dob is None) == (self.age_years is None):
            raise ValueError("Exactly one of dob or age_years is required")
        if self.dob is not None and self.dob > latest_date_anywhere():
            raise ValueError("dob cannot be in the future")
        if self.age_years is not None and (self.age_years < 0 or self.age_years > MAX_AGE_YEARS):
            raise ValueError("age_years must be between 0 and 130")
        if self.guardian_name and not self.guardian_relationship:
            raise ValueError("guardian_relationship is required when guardian_name is given")
        # A child cannot consent or be contacted on their own account, so the
        # registration of a minor names the guardian (QA 12 Oct 2026: a
        # 3-year-old was registered with no guardian and "gave" consent).
        age = self.age_years if self.dob is None else _age_on(self.dob, latest_date_anywhere())
        if age > MAX_AGE_YEARS:
            raise ValueError("dob gives an age above 130")
        if age < ADULT_AGE_YEARS and not self.guardian_name:
            raise ValueError("guardian_name and guardian_relationship are required for a patient under 18")
        return self


PATIENT_UPDATE_FIELDS: tuple[str, ...] = (
    "full_name", "sex", "dob", "age_years", "mobile",
    "guardian_name", "guardian_relationship",
    "address_line", "village_town", "district", "state_code", "pincode",
)
# Sending null for one of these clears it. full_name and sex are never
# cleared, and dob/age_years are replaced by each other rather than blanked.
PATIENT_CLEARABLE_FIELDS: frozenset[str] = frozenset({
    "mobile", "guardian_name", "guardian_relationship",
    "address_line", "village_town", "district", "state_code", "pincode",
})


class PatientUpdate(BaseModel):
    """PATCH /patients/{id} — only the fields present in the body are written.

    A field sent as null is cleared if it is in PATIENT_CLEARABLE_FIELDS; an
    omitted field is left alone.

    `reason` is not stored on the patient row — it is forwarded to the
    audit log's `reason` column so reviewers know WHY a field changed,
    not just what changed (schema doc §26.1 Audit Events).
    """
    full_name: str | None = None
    sex: Sex | None = None
    dob: date | None = None
    age_years: int | None = None
    mobile: str | None = None
    guardian_name: str | None = None
    guardian_relationship: str | None = None
    address_line: AddressLine | None = None
    village_town: PlaceName | None = None
    district: PlaceName | None = None
    state_code: str | None = None
    pincode: str | None = None
    reason: str | None = None  # audit reason, not stored on patient row

    # PATCH must enforce the same rules as POST. A validator on create
    # alone is a rule you can walk around by registering cleanly and then
    # editing — which is the more likely path for bad data anyway, since
    # corrections are where people paste.
    _validate_mobile = field_validator("mobile")(_normalise_mobile)
    _validate_name = field_validator("full_name")(_validate_full_name)
    _validate_guardian = field_validator("guardian_name")(_validate_guardian_name)
    _validate_relationship = field_validator("guardian_relationship")(_validate_guardian_relationship)
    _validate_pin = field_validator("pincode")(_validate_pincode)
    _validate_state = field_validator("state_code")(_validate_state_code)
    _validate_address = field_validator("address_line", "village_town", "district")(_validate_address_part)

    @model_validator(mode="before")
    @classmethod
    def _abha_is_not_a_demographic(cls, data: object) -> object:
        # An ABHA number is an identity asserted by NHA. Accepting it here
        # would let any desk edit attach someone else's health account to
        # this patient without OTP verification.
        if isinstance(data, dict) and "abha_number" in data:
            raise ValueError(
                "abha_number cannot be edited; link or unlink it through ABHA verification"
            )
        return data

    @model_validator(mode="after")
    def _at_least_one_field(self) -> PatientUpdate:
        supplied = self.model_fields_set & set(PATIENT_UPDATE_FIELDS)
        if not supplied:
            raise ValueError("At least one patient field must be supplied for update")
        for field in supplied - PATIENT_CLEARABLE_FIELDS:
            if getattr(self, field) is None and field not in ("dob", "age_years"):
                raise ValueError(f"{field} cannot be cleared")
        if self.dob is not None and self.age_years is not None:
            raise ValueError("dob and age_years cannot both be supplied")
        if {"dob", "age_years"} <= supplied and self.dob is None and self.age_years is None:
            raise ValueError("dob and age_years cannot both be cleared")
        if self.age_years is not None and not 0 <= self.age_years <= 130:
            raise ValueError("age_years must be between 0 and 130")
        return self


class PatientOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    uhid: str | None
    thid: str | None
    full_name: str
    sex: str
    dob: date | None
    age_years: int | None
    mobile: str | None
    abha_number: str | None
    identity_path: str
    identity_status: str
    photo_file_id: uuid.UUID | None
    facility_id: uuid.UUID
    created_at: datetime


class PatientDetailOut(PatientOut):
    """PatientOut plus the fields a single-record read needs."""

    status: str
    merged_into_patient_id: uuid.UUID | None = None
    merged_from_patient_id: uuid.UUID | None = None
    row_version: int
    guardian_name: str | None = None
    guardian_relationship: str | None = None
    address_line: str | None = None
    village_town: str | None = None
    district: str | None = None
    state_code: str | None = None
    pincode: str | None = None


class PatientPhotoOut(BaseModel):
    photo_file_id: uuid.UUID
    download_url: str | None = None
    status: str = "ok"



class PatientSearchRequest(BaseModel):
    full_name: str | None = None
    dob: date | None = None
    mobile: str | None = None
    uhid: str | None = None
    aadhaar_number: str | None = None
    abha_number: str | None = None
    # A patient who knows only their age (registered by age, or no papers):
    # matched against stored age_years or a DOB in that year range, +-2 years.
    age_years: int | None = Field(default=None, ge=0, le=130)
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=20, ge=1, le=100)

    _validate_aadhaar = field_validator("aadhaar_number")(_normalise_aadhaar)
    _validate_mobile = field_validator("mobile")(_normalise_mobile)
    _validate_abha = field_validator("abha_number")(_normalise_abha)
    _validate_uhid = field_validator("uhid")(_normalise_uhid)
    _validate_name = field_validator("full_name")(_validate_full_name)

    @model_validator(mode="after")
    def _at_least_one_criterion(self) -> PatientSearchRequest:
        if not any([self.full_name, self.mobile, self.uhid, self.aadhaar_number, self.abha_number]):
            raise ValueError("At least one search criterion is required")
        if self.full_name and self.dob is None and self.age_years is None:
            raise ValueError("dob or age_years is required when searching by full_name")
        if self.dob is not None and self.dob > latest_date_anywhere():
            raise ValueError("dob cannot be in the future")
        if self.dob is not None and self.age_years is not None:
            raise ValueError("Search by dob or by age_years, not both")
        return self


class PatientSearchResult(BaseModel):
    id: uuid.UUID
    uhid: str | None
    thid: str | None = None
    full_name: str
    sex: str
    age_years: int | None
    dob: date | None = None
    mobile_masked: str | None
    match_score: float
    matched_on: str  # "aadhaar" | "abha" | "uhid" | "thid" | "merged_identifier" | "mobile" | "name_dob" | "name_age"
    # Every criterion this patient matched, strongest first. matched_on is the
    # first; a mobile hit whose name and DOB also match says so (QA 10 Oct).
    matched_fields: list[str] = Field(default_factory=list)
    merged_from_uhid: str | None = None
    # Lets the desk show the face beside the name; the image is read separately.
    photo_file_id: uuid.UUID | None = None


class PatientSearchResponse(BaseModel):
    items: list[PatientSearchResult]
    page: int
    page_size: int
    total: int

class MergeRequestCreate(BaseModel):
    source_patient_id: uuid.UUID
    target_patient_id: uuid.UUID
    source_type: str  # "thid" | "duplicate_uhid" (MergeSourceType enum)
    reason: OptionalReason = None


class MergeActionRequest(BaseModel):
    reason: OptionalReason = None  # required for reject, optional for approve


class MergeLogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    source_type: str
    source_patient_id: uuid.UUID
    target_patient_id: uuid.UUID
    requested_by: uuid.UUID
    requested_at: datetime
    approved_by: uuid.UUID | None
    approved_at: datetime | None
    status: str
    reason: str | None
    decision_reason: str | None = None
