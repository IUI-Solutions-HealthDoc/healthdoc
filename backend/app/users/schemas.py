import re
import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, EmailStr, Field, field_validator, model_validator

from app.common.given_reason import GivenReason
from app.users.role_policy import DEPARTMENT_REQUIRED, department_missing, role_conflict_message

_E164_RE = re.compile(r"^\+[1-9]\d{6,14}$")
_IN_E164_RE = re.compile(r"^\+91\d{10}$")


def _validate_mobile(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if cleaned.startswith("+91"):
        if not _IN_E164_RE.fullmatch(cleaned):
            raise ValueError("Indian mobile numbers must be +91 followed by 10 digits")
        return cleaned
    if not _E164_RE.fullmatch(cleaned):
        raise ValueError("Enter a valid international phone number in E.164 format (e.g. +919876543210)")
    return cleaned


StaffUsername = Annotated[
    str,
    Field(
        min_length=3,
        max_length=100,
        pattern=r"^[A-Za-z0-9._-]+$",
        description="Keycloak login id; spaces are not valid.",
    ),
]
FacilityStaffRole = Literal[
    "receptionist",
    "doctor",
    "nurse",
    "lab_tech",
    "radiology_tech",
    "pharmacist",
    "emergency",
    "supervisor",
    "billing",
    "admin",
    "hod",
    "auditor",
]


def _compatible_roles(roles: list[str]) -> list[str]:
    conflict = role_conflict_message(roles)
    if conflict:
        raise ValueError(conflict)
    return roles


#: Shared by both ways of creating a login, so neither can become the way
#: around the other.
StaffRoles = Annotated[
    list[FacilityStaffRole],
    Field(
        min_length=1,
        description="One or more facility staff roles that may be held together (app/users/role_policy.py). "
                    "Patient and platform-superadmin use separate flows.",
    ),
    AfterValidator(_compatible_roles),
]


class UserCreate(BaseModel):
    username: StaffUsername
    full_name: str = Field(min_length=1, max_length=150)
    email: EmailStr | None = None
    mobile: str | None = None
    designation: str | None = Field(default=None, max_length=100)
    employee_id: str | None = Field(default=None, max_length=30)
    registration_number: str | None = Field(default=None, max_length=50)
    registration_identifier_type: str | None = Field(default=None, min_length=1, max_length=50)
    registration_identifier_system: str | None = Field(default=None, min_length=1, max_length=255)
    qualification: str | None = Field(default=None, max_length=100)
    department_id: uuid.UUID | None = None
    #: Ignored — the account is created at the authenticated admin's facility.
    #: Optional rather than removed so existing callers keep validating; the
    #: router refuses a value that disagrees with the caller's own facility.
    facility_id: uuid.UUID | None = None
    roles: StaffRoles
    temporary_password: str = Field(min_length=8)

    @field_validator("full_name")
    @classmethod
    def _clean_full_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Full name cannot be blank")
        return cleaned

    @field_validator("mobile")
    @classmethod
    def _check_mobile(cls, v: str | None) -> str | None:
        return _validate_mobile(v)

    @model_validator(mode="after")
    def _hod_has_a_department(self) -> "UserCreate":
        if department_missing(self.roles, self.department_id):
            raise ValueError(DEPARTMENT_REQUIRED)
        return self


class UserUpdate(BaseModel):
    full_name: Annotated[str, Field(min_length=1, max_length=150)] | None = None
    email: EmailStr | None = None
    mobile: str | None = None
    designation: str | None = Field(default=None, max_length=100)
    employee_id: str | None = Field(default=None, max_length=30)
    registration_number: str | None = Field(default=None, max_length=50)
    registration_identifier_type: str | None = Field(default=None, min_length=1, max_length=50)
    registration_identifier_system: str | None = Field(default=None, min_length=1, max_length=255)
    qualification: str | None = Field(default=None, max_length=100)
    department_id: uuid.UUID | None = None

    @field_validator("full_name")
    @classmethod
    def _clean_full_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Full name cannot be blank")
        return cleaned

    @field_validator("mobile")
    @classmethod
    def _check_mobile(cls, v: str | None) -> str | None:
        return _validate_mobile(v)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    keycloak_sub: str
    username: str
    full_name: str
    email: str | None
    mobile: str | None
    designation: str | None
    employee_id: str | None
    registration_number: str | None
    registration_identifier_type: str | None = None
    registration_identifier_system: str | None = None
    qualification: str | None
    facility_id: uuid.UUID
    department_id: uuid.UUID | None
    is_active: bool
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------- 0028 maker-checker

class AccountRequestCreate(BaseModel):
    """Ask for a staff account. Creates nothing until an approver acts."""

    requested_for_full_name: str = Field(min_length=1, max_length=150)
    requested_username: StaffUsername
    requested_roles: StaffRoles
    #: Required for an HOD, optional for everyone else.
    department_id: uuid.UUID | None = None
    designation: str | None = Field(default=None, max_length=100)
    employee_id: str | None = Field(default=None, max_length=30)
    registration_number: str | None = Field(default=None, max_length=50)
    qualification: str | None = Field(default=None, max_length=100)
    email: EmailStr | None = None
    mobile: str | None = None
    justification: GivenReason = Field(
        min_length=10,
        description="Why this account is needed. Required, and required to say "
                    "something — an approver cannot exercise judgement on a blank.",
    )

    @field_validator("requested_for_full_name")
    @classmethod
    def _clean_requested_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Full name cannot be blank")
        return cleaned

    @field_validator("mobile")
    @classmethod
    def _check_mobile(cls, v: str | None) -> str | None:
        return _validate_mobile(v)

    @model_validator(mode="after")
    def _hod_has_a_department(self) -> "AccountRequestCreate":
        if department_missing(self.requested_roles, self.department_id):
            raise ValueError(DEPARTMENT_REQUIRED)
        return self
    #: No facility_id. The request is raised at the requester's own facility,
    #: from the token — same rule as UserCreate.


class AccountRequestApprove(BaseModel):
    temporary_password: str = Field(min_length=8)


class AccountRequestReject(BaseModel):
    reason: GivenReason = Field(
        min_length=1,
        description="Recorded on the request. A refusal with no reason is not "
                    "reviewable afterwards.",
    )


class AccountRequestOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    facility_id: uuid.UUID
    requested_for_full_name: str
    requested_username: str
    requested_roles: list[str]
    department_id: uuid.UUID | None
    designation: str | None
    employee_id: str | None
    registration_number: str | None
    qualification: str | None
    email: str | None
    mobile: str | None
    justification: str
    requested_by: uuid.UUID
    requested_by_name: str | None = None
    status: str
    decided_by: uuid.UUID | None
    decided_by_name: str | None = None
    decided_at: datetime | None
    rejection_reason: str | None
    #: Set on approval — the users.id that was created. Null otherwise.
    created_user_id: uuid.UUID | None
    created_at: datetime
    updated_at: datetime


class AccountRequestListOut(BaseModel):
    items: list[AccountRequestOut]
    page: int
    page_size: int
