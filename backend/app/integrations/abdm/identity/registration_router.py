"""Finding an ABHA by mobile number, and linking one proved before registration.

M1 VRFY_ABHA_301-308: the desk sees the masked profiles on a mobile number, the
patient picks theirs, and only then is an OTP sent. The verify step is
POST /abdm/abha/login/verify-otp, the same as for every other identifier. For a
person with no chart it answers with a registration offer, whose ticket the
link route below redeems once the chart exists.
"""

import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.audit.actions import AuditAction
from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, require_roles
from app.common.clinical_write import ClinicalWriteKey, clinical_write
from app.integrations.abdm.client import AbdmNotConfigured, AbdmRejected, AbdmUnavailable
from app.integrations.abdm.identity import registration
from app.integrations.abdm.identity import service as identity_service
from app.integrations.abdm.identity.crypto import AbdmPublicKeyMissing
from app.integrations.abdm.identity.otp_session import OtpSessionMismatch, OtpSessionNotFound
from app.integrations.abdm.identity.router import (
    _RESEND_REFUSALS,
    AbhaIssuedOut,
    DbSession,
    OtpRequestedOut,
    _abdm_down,
    _bind_issued_identity,
    _identity_error,
    _patient_or_registration_desk,
    _require_captcha,
    _resend_refused,
    _unavailable,
)
from app.patients.models import Patient

log = logging.getLogger("healthdoc.abdm")
router = APIRouter(prefix="/abdm/abha", tags=["abdm"])
_LINK_ENDPOINT = "abdm.abha.registration.link"


class AbhaSearchRequest(BaseModel):
    mobile: str = Field(pattern=r"^\d{10}$")
    captcha_id: str = Field(max_length=64)
    captcha_answer: str = Field(max_length=16)
    #: None before the person is registered.
    patient_id: uuid.UUID | None = None


class FoundProfileOut(BaseModel):
    index: int
    #: Masked: the person has not proved it is theirs yet.
    abha_number: str
    name: str | None
    gender: str | None


class AbhaSearchOut(BaseModel):
    session_id: str
    profiles: list[FoundProfileOut]


class ProfileOtpRequest(BaseModel):
    session_id: str
    index: int


class RegistrationLinkRequest(BaseModel):
    ticket: uuid.UUID
    patient_id: uuid.UUID


@router.post(
    "/search",
    response_model=AbhaSearchOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def search_by_mobile(
    payload: AbhaSearchRequest, current_db_user: CurrentDbUser, db: DbSession
) -> AbhaSearchOut:
    """The masked ABHA profiles on a mobile number. Sends no OTP."""
    await _patient_or_registration_desk(db, current_db_user, payload.patient_id)
    await _require_captcha(payload.captcha_id, payload.captcha_answer)
    not_found = {"code": "abha_not_found_for_mobile", "message": identity_service.NO_ABHA_ON_MOBILE}
    try:
        found = await identity_service.search_abha_by_mobile(
            mobile=payload.mobile,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
            patient_id=str(payload.patient_id) if payload.patient_id else None,
        )
    except AbdmNotConfigured:
        raise _unavailable("ABDM credentials are not configured on this server") from None
    except AbdmPublicKeyMissing:
        raise _unavailable("ABDM public certificate is not configured on this server") from None
    except AbdmUnavailable as exc:
        raise _abdm_down(exc) from None
    except AbdmRejected as exc:
        log.warning("ABDM declined an ABHA search (%s)", exc.status_code)
        if exc.status_code == 404:
            raise HTTPException(404, not_found) from None
        if "mobile" in identity_service.rejection_fields(exc.detail):
            raise HTTPException(
                400, {"code": "mobile_invalid", "message": "Please enter a valid mobile number."}
            ) from None
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        if exc.code == not_found["code"]:
            raise HTTPException(404, not_found) from None
        raise _identity_error(exc) from exc
    # A name and a masked number for any mobile typed here: who looked is kept,
    # what they typed is not.
    await write_audit_log(
        db,
        facility_id=current_db_user.facility_id,
        action=AuditAction.VIEW,
        resource_type="abha_search",
        user_id=current_db_user.id,
        resource_id=uuid.UUID(found.session_id),
        patient_id=payload.patient_id,
        new_value={"profiles_shown": len(found.profiles)},
    )
    return AbhaSearchOut(
        session_id=found.session_id,
        profiles=[
            FoundProfileOut(index=p.index, abha_number=p.abha_number, name=p.name, gender=p.gender)
            for p in found.profiles
        ],
    )


@router.post(
    "/search/request-otp",
    response_model=OtpRequestedOut,
    dependencies=[Depends(require_roles("receptionist", "doctor"))],
)
async def request_profile_otp(
    payload: ProfileOtpRequest, current_db_user: CurrentDbUser
) -> OtpRequestedOut:
    """Send the OTP for the chosen profile, or send it again (VRFY_ABHA_304)."""
    try:
        result = await identity_service.request_profile_otp(
            session_id=payload.session_id,
            index=payload.index,
            facility_id=str(current_db_user.facility_id),
            started_by=str(current_db_user.id),
        )
    except (OtpSessionNotFound, OtpSessionMismatch):
        raise HTTPException(
            404,
            {"code": "otp_session_not_found", "message": "This search has expired. Search again."},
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
        log.warning("ABDM declined a profile OTP (%s)", exc.status_code)
        raise HTTPException(502, {"code": "abdm_rejected", "message": "ABDM declined the request"}) from exc
    except identity_service.AbdmIdentityError as exc:
        raise _identity_error(exc) from exc
    return OtpRequestedOut(
        session_id=result.session_id,
        masked_mobile=result.masked_mobile,
        resends_remaining=result.resends_remaining,
    )


@router.post(
    "/registration/link",
    response_model=AbhaIssuedOut,
    dependencies=[Depends(require_roles("receptionist"))],
)
async def link_registered_patient(
    payload: RegistrationLinkRequest,
    current_db_user: CurrentDbUser,
    db: DbSession,
    idempotency_key: ClinicalWriteKey,
) -> AbhaIssuedOut:
    """Link an ABHA proved before registration to the chart it belongs to: the
    one just registered, or the one the person already had (VRFY_ABHA_306)."""
    patient = (
        await db.execute(
            select(Patient)
            .where(
                Patient.id == payload.patient_id,
                Patient.facility_id == current_db_user.facility_id,
                Patient.deleted_at.is_(None),
                Patient.merged_into_patient_id.is_(None),
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if patient is None:
        raise HTTPException(404, {"code": "patient_not_found", "message": "Patient not found"})

    async def write() -> AbhaIssuedOut:
        try:
            abha = await registration.redeem(
                payload.ticket, facility_id=current_db_user.facility_id, staff_id=current_db_user.id
            )
        except registration.TicketNotFound:
            raise HTTPException(
                404,
                {
                    "code": "abha_verification_expired",
                    "message": "This ABHA verification has expired. Verify the ABHA again.",
                },
            ) from None
        if registration.holds_another(patient, abha):
            raise HTTPException(
                409,
                {
                    "code": "patient_has_another_abha",
                    "message": "This patient's record already has a different ABHA",
                },
            )
        # CRT_ABHA_116: a mismatch in name, gender or age is another person.
        differing = [] if registration.holds(patient, abha) else registration.differences(patient, abha)
        if differing:
            raise HTTPException(
                409,
                {
                    "code": "abha_details_differ",
                    "message": "The name, gender or date of birth on this record differs from the ABHA",
                    "fields": differing,
                },
            )
        issued = identity_service.AbhaIssued(
            abha_number=abha.abha_number or "",
            abha_address=abha.abha_address,
            linking_token=abha.token,
            name=abha.name,
            gender=None,
            date_of_birth=abha.date_of_birth,
            token_kind=abha.token_kind,
        )
        before = patient.identity_status
        await _bind_issued_identity(db, current_db_user, patient, issued)
        await write_audit_log(
            db,
            facility_id=patient.facility_id,
            action=AuditAction.UPDATE,
            resource_type="patients",
            user_id=current_db_user.id,
            resource_id=patient.id,
            patient_id=patient.id,
            old_value={"identity_status": before},
            new_value={
                "abha_linked": True,
                "identity_status": patient.identity_status,
                "abha_verification": str(payload.ticket),
            },
        )
        return AbhaIssuedOut(
            abha_number=abha.abha_number or "",
            abha_address=abha.abha_address,
            name=abha.name,
            linked_patient_id=patient.id,
            has_nha_card=bool(abha.token),
        )

    result = await clinical_write(
        db, idempotency_key, _LINK_ENDPOINT, payload, current_db_user, AbhaIssuedOut, write, status=200
    )
    try:
        await registration.finish(payload.ticket)
    except Exception:
        # Redis expires it anyway; the link is saved, so do not report a failure.
        log.error("ABHA linked after registration; ticket cleanup failed")
    return result
