"""patients module router — registration, search, update, merge endpoints."""
import hashlib
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, UploadFile, Header
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.context import AuditActor
from app.audit.deps import get_current_actor_dependency
from app.audit.service import write_audit_log
from app.auth.deps import CurrentDbUser, DbUser, require_roles
from app.common.client_address import client_address
from app.common.db import get_db
from app.common.patient_scope import facility_today
from app.common.idempotency import (
    check_idempotency,
    hash_request_body,
    require_idempotency_key,
    RequiredIdempotencyKey,
    record_idempotent_response,
)
from app.files import service as files_service
from app.patients.models import Patient
from app.patients.schemas import (
    MergeActionRequest, MergeLogOut, MergeRequestCreate,
    PatientCreate, PatientDetailOut, PatientPhotoOut,
    PatientSearchRequest, PatientSearchResponse, PatientSearchResult,
    PatientUpdate,
)
from app.patients.service import (
    approve_merge, build_aadhaar_identifier, find_duplicate_by_aadhaar, find_probable_duplicates,
    generate_uhid, mask_mobile, reject_merge, request_merge,
    search_patients, update_patient,
)
from app.users.models import Facility

router = APIRouter(prefix="/patients", tags=["patients"])

_REGISTER_ENDPOINT = "POST /patients"
_PHOTO_CONTENT_TYPES = frozenset({"image/jpeg", "image/png"})


class _PhotoFingerprint(BaseModel):
    sha256: str


class _NoBody(BaseModel):
    pass


# Module-liveness stub. Gated on `admin` for the same reason ot/, outbox/,
# blood_bank/, registration/ and security_audit/ already are: an
# unauthenticated endpoint on a health system is a finding regardless of
# payload, and the response still discloses which modules exist — useful
# reconnaissance, useless to a legitimate caller.
#
# Fourteen of these were still public after the WASA M4 pass closed five of
# them, so `make contract`-style module enumeration remained available to
# anyone who could reach the host. Nothing consumes them: no frontend call, no
# e2e script, no compose healthcheck (those probe Mongo and Redis directly),
# no Grafana panel.
@router.get("/ping", dependencies=[Depends(require_roles("admin"))])
async def ping() -> dict:
    return {"module": "patients", "status": "ok"}


@router.post(
    "",
    status_code=201,
    # The confirmation card prints the guardian and address the desk just typed.
    response_model=PatientDetailOut,
    dependencies=[Depends(require_roles("receptionist", "admin"))],
)
async def register_patient(
    payload: PatientCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    idempotency_key: str = Depends(require_idempotency_key),
) -> Patient:
    """Register a new patient.

    facility_id comes from the authenticated user's token — never from the
    request body (B3 fix: a receptionist at facility A must not be able to
    register patients into facility B).

    Idempotency-Key header required: a network retry with the same key
    returns the original patient instead of creating a duplicate (real
    reserve-then-store, not just header presence check).
    """
    # Real idempotency: reserve the key before doing any work, replay if seen
    request_hash = hash_request_body(payload)
    existing = await check_idempotency(
        db, idempotency_key, _REGISTER_ENDPOINT, request_hash,
        user_id=current_db_user.id,
    )
    if existing is not None:
        return existing.response_body  # replay stored response

    facility = await db.get(Facility, current_db_user.facility_id)
    if not facility:
        raise HTTPException(404, "Facility not found")

    # B8: duplicate Aadhaar check before insert
    if payload.aadhaar_number:
        duplicate = await find_duplicate_by_aadhaar(
            db,
            aadhaar_number=payload.aadhaar_number,
            facility_id=current_db_user.facility_id,
        )
        if duplicate:
            raise HTTPException(409, {
                "code": "duplicate_aadhaar",
                "candidate_patient_id": str(duplicate.id),
                "message": "A patient with this Aadhaar number already exists",
            })

    # An ABHA number belongs to one person: the unique constraint
    # (facility_id, abha_number) used to surface as a bare 500 (QA 10 Oct 2026).
    if payload.abha_number:
        holder = (await db.execute(select(Patient).where(
            Patient.facility_id == current_db_user.facility_id,
            Patient.abha_number == payload.abha_number,
            Patient.deleted_at.is_(None),
        ))).scalars().first()
        if holder is not None:
            raise HTTPException(409, {
                "code": "duplicate_abha",
                "candidate_patient_id": str(holder.id),
                "candidate_uhid": holder.uhid,
                "message": f"This ABHA number is already linked to patient {holder.uhid or holder.thid}",
            })

    # Same name, same date of birth (or age) and same mobile is almost always
    # the same person registered twice, which splits their history across two
    # UHIDs. Searching first is optional at the desk, so the server asks.
    if payload.mobile and not payload.confirm_not_duplicate:
        probable = await find_probable_duplicates(
            db, facility_id=current_db_user.facility_id, full_name=payload.full_name,
            mobile=payload.mobile, dob=payload.dob, age_years=payload.age_years,
        )
        if probable:
            raise HTTPException(409, {
                "code": "possible_duplicate",
                "message": "A patient with the same name, age and mobile is already registered. "
                           "Open that record, or confirm this is a different person.",
                "candidates": [
                    {"patient_id": str(p.id), "uhid": p.uhid, "full_name": p.full_name,
                     "age_years": p.age_years, "dob": p.dob.isoformat() if p.dob else None}
                    for p in probable
                ],
            })

    # TZ fix: derive year from facility's local timezone, not UTC
    uhid = await generate_uhid(
        db,
        state_code=facility.state_code,
        facility_code=facility.code,
        facility_timezone=facility.timezone,
    )

    if payload.aadhaar_number:
        identity_path = "aadhaar_mobile"
    else:
        identity_path = "demographics_only"

    computed_age_years = payload.age_years
    if payload.dob is not None:
        today = await facility_today(db, facility.id)
        if payload.dob > today:
            raise HTTPException(422, {
                "code": "dob_in_future",
                "message": "Date of birth cannot be after today at this facility",
            })
    if payload.dob is not None and computed_age_years is None:
        computed_age_years = (today.year - payload.dob.year) - (
            (today.month, today.day) < (payload.dob.month, payload.dob.day)
        )

    patient = Patient(
        uhid=uhid,
        full_name=payload.full_name,
        sex=payload.sex,
        dob=payload.dob,
        age_years=computed_age_years,
        mobile=payload.mobile,
        abha_number=payload.abha_number,
        guardian_name=payload.guardian_name,
        guardian_relationship=payload.guardian_relationship,
        address_line=payload.address_line,
        village_town=payload.village_town,
        district=payload.district,
        state_code=payload.state_code,
        pincode=payload.pincode,
        facility_id=current_db_user.facility_id,  # B3: from token, not payload
        identity_path=identity_path,
        identity_status="identity_unverified",
        created_by=current_db_user.id,
    )
    db.add(patient)
    try:
        async with db.begin_nested():
            await db.flush()
    except IntegrityError:
        # A concurrent registration took the same ABHA number between the
        # check above and this insert.
        raise HTTPException(409, {
            "code": "duplicate_abha",
            "message": "This ABHA number is already linked to another patient",
        }) from None

    if payload.aadhaar_number:
        db.add(build_aadhaar_identifier(
            patient_id=patient.id,
            aadhaar_number=payload.aadhaar_number,
            captured_by=current_db_user.id,
        ))
        await db.flush()

    await db.refresh(patient)

    # DPDP data-access logging (#290). Creating a patient record is the first
    # time this person's data exists in the system and it was leaving no audit
    # row at all: Patient has no __audit_resource_type__, so listeners.py never
    # sees it, and the only audited_mutation() calls in patients/service.py are
    # on update/merge. Proven against the running stack rather than inferred —
    # six patients in the dev database, zero audit_logs rows for any of them.
    #
    # Written here rather than by opting Patient into listeners.py on purpose.
    # patients/service.py:368 states why: update_patient() already writes its
    # own row, so flipping the automatic opt-in would double-write every update
    # the moment the B7 rollout lands. This closes the create gap without
    # colliding with that rollout.
    #
    # IDENTIFIERS ONLY, NEVER THE PERSONAL DATA. audit_logs is append-only
    # (0004's trigger), so anything copied in cannot be erased — and a DPDP
    # erasure request has to be satisfiable. Recording full_name/mobile/dob
    # here would build a second, indelible copy of exactly the data the patient
    # can demand be deleted. Who created which record is the compliance
    # question; duplicating the record is not.
    await write_audit_log(
        db,
        facility_id=patient.facility_id,
        action=AuditAction.CREATE,
        resource_type="patients",
        user_id=current_db_user.id,
        resource_id=patient.id,
        patient_id=patient.id,
        new_value={
            "uhid": patient.uhid,
            "identity_path": patient.identity_path,
            "identity_status": patient.identity_status,
        },
    )

    # Store response so retries replay it without re-running registration
    response = PatientDetailOut.model_validate(patient).model_dump(mode="json")
    # user_id is REQUIRED here, not optional. check_idempotency() above reads
    # with user_id=current_db_user.id, and the uniqueness key is
    # (key, user_id, endpoint) per 0003a — so recording without it stores NULL,
    # the replay lookup never matches, and idempotency silently does nothing:
    # a retried registration creates a second patient. Failing open is worse
    # than failing loud here.
    await record_idempotent_response(
        db, idempotency_key, _REGISTER_ENDPOINT, 201, response,
        user_id=current_db_user.id,
    )

    return patient


_REGISTER_SEARCH_ROLES = ("receptionist", "doctor", "nurse", "pharmacist", "admin")


@router.post(
    "/search",
    response_model=PatientSearchResponse,
    # Doctor and nurse workspaces reuse the same masked, facility-scoped picker
    # for consent. Advertising /consent to them while denying this prerequisite
    # made the screen fail before it could request a single consent record.
    # The lab needs it for one step only: naming the recipient of a crossmatch
    # (test round, 30 Dec 2026: the blood bank screen answered 403 there).
    dependencies=[
        Depends(require_roles(*_REGISTER_SEARCH_ROLES, "lab_tech"))
    ],
)
async def search_patients_endpoint(
    payload: PatientSearchRequest,
    current_db_user: CurrentDbUser,  # B4: facility_id from token
    db: AsyncSession = Depends(get_db),
) -> PatientSearchResponse:
    """Search patients within the caller's facility only.

    facility_id is always sourced from current_db_user — never from the
    request body (B4 fix: cross-facility search is consent-gated, not a
    default behaviour any receptionist can trigger by supplying a UUID).

    A lab technician finds one patient by the number on the request form. They
    can't look through the register by name, age or identity number.
    """
    by_number = payload.uhid or payload.mobile
    beyond = (payload.full_name, payload.dob, payload.age_years, payload.aadhaar_number, payload.abha_number)
    if not set(_REGISTER_SEARCH_ROLES).intersection(current_db_user.roles) and (not by_number or any(beyond)):
        raise HTTPException(403, "Search with the patient's UHID or mobile number.")
    results, total = await search_patients(
        db,
        full_name=payload.full_name,
        dob=payload.dob,
        mobile=payload.mobile,
        uhid=payload.uhid,
        aadhaar_number=payload.aadhaar_number,
        abha_number=payload.abha_number,
        age_years=payload.age_years,
        facility_id=current_db_user.facility_id,  # B4: unconditional, from token
        page=payload.page,
        page_size=payload.page_size,
    )
    items = []
    for patient, score, matched_on, merged_from, matched_fields in results:
        items.append(
            PatientSearchResult(
                id=patient.id,
                uhid=patient.uhid,
                thid=patient.thid,
                full_name=patient.full_name,
                sex=patient.sex,
                age_years=patient.age_years,
                dob=patient.dob,
                mobile_masked=mask_mobile(patient.mobile),
                match_score=round(score, 3),
                matched_on=matched_on,
                matched_fields=matched_fields,
                merged_from_uhid=merged_from,
                photo_file_id=patient.photo_file_id,
            )
        )
    return PatientSearchResponse(
        items=items, page=payload.page, page_size=payload.page_size, total=total,
    )


@router.patch(
    "/{patient_id}",
    response_model=PatientDetailOut,
    dependencies=[Depends(require_roles("receptionist", "admin"))],
)
async def update_patient_endpoint(
    patient_id: uuid.UUID,
    payload: PatientUpdate,
    current_db_user: CurrentDbUser,
    idempotency_key: RequiredIdempotencyKey,
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
    actor: AuditActor = Depends(get_current_actor_dependency),
    db: AsyncSession = Depends(get_db),
) -> PatientDetailOut:
    """Correct a patient's details.

    If-Match carries the row_version the desk read. Two desks correcting the
    same chart would otherwise each save a whole form, and the second would put
    the first one's typo back without either of them knowing."""
    endpoint = "PATCH /patients"
    patient = await db.get(Patient, patient_id, with_for_update=True)
    if (
        patient is None or patient.deleted_at is not None
        or patient.facility_id != current_db_user.facility_id
    ):
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    cached = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(payload, patient_id),
        user_id=current_db_user.id,
    )
    if cached is not None:
        return PatientDetailOut.model_validate(cached.response_body)

    if if_match is None:
        raise HTTPException(
            428, {"code": "if_match_required", "message": "If-Match header is required"},
        )
    try:
        expected_version = int(if_match)
    except ValueError:
        raise HTTPException(400, {
            "code": "invalid_if_match",
            "message": "If-Match must be an integer row_version",
        }) from None
    if expected_version != patient.row_version:
        raise HTTPException(409, {
            "code": "stale_write",
            "message": "Someone else changed this record after you opened it. Review it and save again.",
            "current": PatientDetailOut.model_validate(patient).model_dump(mode="json"),
        })

    try:
        updated = await update_patient(
            db,
            patient_id=patient_id,
            facility_id=current_db_user.facility_id,
            payload=payload,
            updated_by=current_db_user.id,
            reason=payload.reason,
        )
    except ValueError as e:
        code = str(e)
        if code == "patient_not_found":
            raise HTTPException(404, _PATIENT_NOT_FOUND) from None
        if code == "cannot_update_merged_patient":
            raise HTTPException(409, {
                "code": "cannot_update_merged_patient",
                "message": "This record was merged into another one. Correct that record instead.",
            }) from None
        if code in _PATIENT_UPDATE_REFUSALS:
            raise HTTPException(422, {"code": code, "message": _PATIENT_UPDATE_REFUSALS[code]}) from None
        raise HTTPException(400, str(e)) from None
    result = PatientDetailOut.model_validate(updated)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, result.model_dump(mode="json"),
        user_id=current_db_user.id,
    )
    return result


_PATIENT_NOT_FOUND = {"code": "patient_not_found", "message": "Patient not found"}

_PATIENT_UPDATE_REFUSALS = {
    "dob_in_future": "Date of birth cannot be after today",
    "age_out_of_range": "Date of birth gives an age above 130",
    "dob_or_age_required": "A patient needs either a date of birth or an age",
    "guardian_required": "A patient under 18 needs a guardian's name and relationship",
    "guardian_relationship_required": "Enter how the guardian is related to the patient",
}


@router.post(
    "/merge",
    status_code=201,
    response_model=MergeLogOut,
    dependencies=[Depends(require_roles("admin", "supervisor"))],
)
async def request_patient_merge(
    payload: MergeRequestCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> MergeLogOut:
    try:
        return await request_merge(
            db,
            source_patient_id=payload.source_patient_id,
            target_patient_id=payload.target_patient_id,
            source_type=payload.source_type,
            reason=payload.reason,
            requested_by=current_db_user.id,
            caller_facility_id=current_db_user.facility_id,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post(
    "/merge/{merge_id}/approve",
    response_model=MergeLogOut,
    dependencies=[Depends(require_roles("admin", "supervisor"))],
)
async def approve_patient_merge(
    merge_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> MergeLogOut:
    try:
        return await approve_merge(
            db, merge_log_id=merge_id, approved_by=current_db_user.id,
            caller_facility_id=current_db_user.facility_id,
        )
    except ValueError as e:
        if str(e) == "self_approval_not_allowed":
            raise HTTPException(409, {"code": "self_approval_not_allowed"})
        raise HTTPException(400, str(e))


@router.post(
    "/merge/{merge_id}/reject",
    response_model=MergeLogOut,
    dependencies=[Depends(require_roles("admin", "supervisor"))],
)
async def reject_patient_merge(
    merge_id: uuid.UUID,
    payload: MergeActionRequest,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> MergeLogOut:
    try:
        return await reject_merge(
            db, merge_log_id=merge_id,
            rejected_by=current_db_user.id, reason=payload.reason,
            caller_facility_id=current_db_user.facility_id,
        )
    except ValueError as e:
        if str(e) == "self_approval_not_allowed":
            raise HTTPException(409, {"code": "self_approval_not_allowed"})
        raise HTTPException(400, str(e))


# ---------------------------------------------------------------------------
# [#179] Patient history aggregation — role-filtered, consent-checked, access-logged
# [#228] Personal access history — who accessed this patient's data
# ---------------------------------------------------------------------------
import sqlalchemy as sa

from app.common.enums import AccessChannel
from app.consent.access_log import log_patient_data_access
from app.consent.models import DataAccessLog
from app.consent.service import evaluate_clinical_access
from app.patients.history_service import get_patient_history

_HISTORY_ROLES = ("doctor", "nurse", "receptionist", "admin")


@router.get(
    "/{patient_id}",
    response_model=PatientDetailOut,
    dependencies=[
        Depends(
            log_patient_data_access(
                resource_type="patients",
                purpose_code="clinical_review",
                access_channel=AccessChannel.API.value,
                consent_required=False,
            )
        ),
        Depends(require_roles(*_HISTORY_ROLES)),
    ],
    summary="One patient record by id — the header every clinical screen opens with",
)
async def get_patient_endpoint(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> PatientDetailOut:
    """This did not exist.

    A patient could be created, searched, updated, and have their history,
    consents, ABHA and access-history read — but the record itself could not be
    fetched by id. Every clinical screen opens with "load this patient", and
    `PATCH /patients/{id}` implies an edit form that has to populate from
    somewhere. The frontend's `getPatient` mock was standing in for it.

    Declared *below* the /{patient_id}/... sub-routes in this file but that is
    not what decides matching — FastAPI matches on the full path, and
    "/{patient_id}" cannot capture "/{patient_id}/history". The literal
    "/ping", "/search" and "/merge" routes are the ones that must stay above
    this, and they do.

    consent_required=False, unlike /history: this returns the demographic
    header a clinician needs to confirm they have the right person in front of
    them, not the clinical record. The access is still logged. If that framing
    is wrong it is a policy decision, not a code one — flag it.
    """
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        # 404 not 403 — 403 confirms the id exists, which enumerates another
        # facility's patients.
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    # §3 0006 merge repointing rule: every patient read resolves the merge
    # pointer, the same as /history above. A caller holding a pre-merge id must
    # land on the surviving record rather than a tombstone, or they will chart
    # against a patient that no longer accumulates data.
    merged_from_id: uuid.UUID | None = None
    if patient.status == "merged" and patient.merged_into_patient_id:
        merged_from_id = patient.id
        canonical = await db.get(Patient, patient.merged_into_patient_id)
        if canonical is None or canonical.deleted_at is not None:
            raise HTTPException(404, _PATIENT_NOT_FOUND)
        if canonical.facility_id != current_db_user.facility_id:
            raise HTTPException(404, _PATIENT_NOT_FOUND)
        patient = canonical

    detail = PatientDetailOut.model_validate(patient)
    detail.merged_from_patient_id = merged_from_id
    return detail


@router.get(
    "/{patient_id}/history",
    dependencies=[
        Depends(
            log_patient_data_access(
                resource_type="patient_history",
                purpose_code="clinical_review",
                access_channel=AccessChannel.API.value,
                consent_required=True,
            )
        ),
        Depends(require_roles(*_HISTORY_ROLES)),
    ],
    summary="[#179] Aggregated patient history — role-filtered, consent-checked, access-logged",
)
async def get_patient_history_endpoint(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    # §3 0006 merge repointing rule: every patient read resolves the merge
    # pointer. Follow the chain to the canonical record.
    merged_from_id: uuid.UUID | None = None
    if patient.status == "merged" and patient.merged_into_patient_id:
        merged_from_id = patient.id
        canonical = await db.get(Patient, patient.merged_into_patient_id)
        if canonical is None or canonical.deleted_at is not None:
            raise HTTPException(404, _PATIENT_NOT_FOUND)
        if canonical.facility_id != current_db_user.facility_id:
            raise HTTPException(404, _PATIENT_NOT_FOUND)
        patient_id = canonical.id

    access = await evaluate_clinical_access(
        db,
        patient_id=patient_id,
        user_id=current_db_user.id,
    )
    if not access.allowed:
        raise HTTPException(
            403,
            {
                "code": "consent_required",
                "blocked_reason": access.blocked_reason,
                "break_glass_available": "doctor" in current_db_user.roles,
            },
        )

    # Explicit priority list — set iteration is non-deterministic.
    # doctor > nurse > receptionist/admin.
    _ROLE_PRIORITY = ["doctor", "nurse", "receptionist", "admin"]
    role_set = set(current_db_user.roles)
    resolved_role = next((r for r in _ROLE_PRIORITY if r in role_set), "receptionist")

    history = await get_patient_history(
        db,
        patient_id=patient_id,
        role=resolved_role,
    )

    if merged_from_id is not None:
        history["merged_from_patient_id"] = str(merged_from_id)

    return history


@router.get(
    "/{patient_id}/access-history",
    dependencies=[Depends(require_roles("auditor", "admin", "doctor"))],
    summary="[#228] Personal access history — who accessed this patient's data",
)
async def get_patient_access_history(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    rows = (
        await db.execute(
            sa.select(DataAccessLog)
            .where(DataAccessLog.patient_id == patient_id)
            .order_by(DataAccessLog.accessed_at.desc())
            .limit(limit)
            .offset(offset)
        )
    ).scalars().all()

    total = (
        await db.execute(
            sa.select(sa.func.count()).select_from(DataAccessLog).where(
                DataAccessLog.patient_id == patient_id
            )
        )
    ).scalar_one()

    return {
        "patient_id": str(patient_id),
        "total": total,
        "limit": limit,
        "offset": offset,
        "items": [
            {
                "accessed_at": r.accessed_at.isoformat(),
                "user_id": str(r.user_id),
                "role": r.role,
                "resource_type": r.resource_type,
                "purpose_code": r.purpose_code,
                "access_channel": r.access_channel,
                "emergency_access": r.emergency_access,
                "consent_required": r.consent_required,
                "consent_verified": r.consent_verified,
            }
            for r in rows
        ],
    }


# ---------------------------------------------------------------------------
# [#228] Patient portal — own ABHA data
# ---------------------------------------------------------------------------

@router.get(
    "/{patient_id}/abha",
    dependencies=[Depends(require_roles("auditor", "admin", "doctor"))],
    summary="View a patient's ABHA linking data (staff audit)",
)
async def get_patient_abha(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Returns the patient's ABHA number and linking status.

    abha_linking_token_encrypted is NEVER returned — it is a credential,
    not a display field (schema §7: never return encrypted PII fields).
    abha_number is returned as-is per schema §7: "plaintext by design,
    it is a health ID, never a key".

    This route accepts a patient ID, so it is staff-only. Portal access must
    use a self endpoint whose patient ID comes from an authenticated
    account-to-patient binding; that binding is not in the current schema.
    """
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    return {
        "patient_id": str(patient_id),
        "abha_number": patient.abha_number,
        # 0030 columns — present only if migration 0030 has landed (B1).
        # Guard with getattr so this endpoint doesn't 500 on envs where
        # 0030 hasn't run yet.
        "abha_linked_at": (
            getattr(patient, "abha_linked_at", None).isoformat()
            if getattr(patient, "abha_linked_at", None) else None
        ),
        "abha_linking_key_version": getattr(patient, "abha_linking_key_version", None),
        # Linking token encrypted is a credential — never returned.
    }


# ---------------------------------------------------------------------------
# [#228] Patient portal — own consent list
# ---------------------------------------------------------------------------
import importlib as _il
_consent_service = _il.import_module("app.consent.service")

from app.consent.schemas import ConsentRecordOut


@router.get(
    "/{patient_id}/consents",
    response_model=list[ConsentRecordOut],
    dependencies=[
        Depends(
            log_patient_data_access(
                resource_type="consent_records",
                purpose_code="self_review",
                access_channel=AccessChannel.API.value,
                consent_required=False,
            )
        ),
        Depends(require_roles("auditor", "admin", "doctor")),
    ],
    summary="View a patient's consent records (staff audit)",
)
async def get_patient_consents(
    patient_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> list[ConsentRecordOut]:
    """Patient's own consent records, scoped to their facility.

    Viewing one's own consent log is not itself consent-gated
    (consent_required=False) — same ruling as consent/router.py's
    existing /patients/{id}/records endpoint.

    This patient-ID route is staff-only. A portal caller must never be able to
    select a patient ID from the URL.
    """
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    records = await _consent_service.list_consent_records_for_patient(
        db, patient_id, facility_id=current_db_user.facility_id
    )
    return [ConsentRecordOut.model_validate(r) for r in records]


@router.post(
    "/{patient_id}/photo",
    response_model=PatientPhotoOut,
    dependencies=[Depends(require_roles("receptionist", "nurse", "doctor", "admin"))],
)
async def upload_patient_photo(
    patient_id: uuid.UUID,
    upload: UploadFile,
    request: Request,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    idempotency_key: str = Depends(require_idempotency_key),
) -> PatientPhotoOut:
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    data = await upload.read()
    await upload.seek(0)
    # The generic file allow-list also admits PDF and DICOM; neither can be
    # shown on a registration card or used to recognise a patient at the desk.
    if files_service.sniff_content_type(data) not in _PHOTO_CONTENT_TYPES:
        raise HTTPException(422, {"code": "photo_must_be_image",
            "message": "Patient photo must be a JPEG or PNG image"})

    endpoint = f"POST /patients/{patient_id}/photo"
    request_hash = hash_request_body(_PhotoFingerprint(sha256=hashlib.sha256(data).hexdigest()))
    existing = await check_idempotency(db, idempotency_key, endpoint, request_hash, current_db_user.id)
    if existing is not None:
        return PatientPhotoOut.model_validate(existing.response_body)

    previous_photo_id = patient.photo_file_id
    file_record = await files_service.upload_file(
        db,
        upload=upload,
        facility_id=current_db_user.facility_id,
        uploaded_by=current_db_user.id,
        owner_module="patients",
        patient_id=patient.id,
        sensitivity="normal",
        ip_address=client_address(request),
    )
    patient.photo_file_id = file_record.id
    await db.flush()
    await db.refresh(patient)
    await _audit_photo_change(db, patient, current_db_user, previous_photo_id, file_record.id)

    response = PatientPhotoOut(photo_file_id=file_record.id, status="uploaded")
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, response.model_dump(mode="json"), current_db_user.id,
    )
    if previous_photo_id is not None:
        # A replaced photograph is still this person's likeness; unlinking it
        # without erasing would leave it readable by id with no owner screen.
        await _erase_photo(
            db, previous_photo_id, current_db_user, request, reason="Patient photo replaced",
        )
    return response


@router.get(
    "/{patient_id}/photo",
    response_model=PatientPhotoOut,
    dependencies=[Depends(require_roles("receptionist", "nurse", "doctor", "admin"))],
)
async def get_patient_photo(
    patient_id: uuid.UUID,
    request: Request,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> PatientPhotoOut:
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.photo_file_id is None:
        raise HTTPException(404, {"code": "photo_not_found", "message": "Patient has no photo attached"})

    download_url = await files_service.get_download_url(
        db,
        patient.photo_file_id,
        facility_id=current_db_user.facility_id,
        user_id=current_db_user.id,
        ip_address=client_address(request),
    )
    return PatientPhotoOut(photo_file_id=patient.photo_file_id, download_url=download_url, status="ok")


@router.get(
    "/{patient_id}/photo/content",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}, "image/png": {}}}},
    dependencies=[Depends(require_roles("receptionist", "nurse", "doctor", "admin"))],
)
async def get_patient_photo_content(
    patient_id: uuid.UUID,
    request: Request,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> Response:
    """The photo itself, on the application's own address.

    The file store sits on another host, which the page's content policy does
    not let an <img> load from. Widening the policy to that host would let any
    page show any stored file; answering the bytes here keeps it closed.
    """
    patient = await db.get(Patient, patient_id)
    if (patient is None or patient.deleted_at is not None
            or patient.facility_id != current_db_user.facility_id):
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.photo_file_id is None:
        raise HTTPException(404, {"code": "photo_not_found", "message": "Patient has no photo attached"})
    record = await files_service.get_file_record(
        db, patient.photo_file_id, facility_id=current_db_user.facility_id,
    )
    try:
        data = await files_service.read_file_bytes(
            record, max_bytes=files_service.MAX_FILE_SIZE_BYTES,
        )
    except files_service.FileContentUnavailable:
        raise HTTPException(404, {"code": "photo_unavailable",
            "message": "The patient's photo can't be opened"}) from None
    await files_service.record_view_access(
        db, record.id, user_id=current_db_user.id, ip_address=client_address(request),
    )
    return Response(
        content=data,
        media_type=files_service.sniff_content_type(data) or "application/octet-stream",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.delete(
    "/{patient_id}/photo",
    dependencies=[Depends(require_roles("receptionist", "admin"))],
)
async def delete_patient_photo(
    patient_id: uuid.UUID,
    request: Request,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    idempotency_key: str = Depends(require_idempotency_key),
) -> dict:
    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise HTTPException(404, _PATIENT_NOT_FOUND)
    if patient.facility_id != current_db_user.facility_id:
        raise HTTPException(404, _PATIENT_NOT_FOUND)

    endpoint = f"DELETE /patients/{patient_id}/photo"
    existing = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(_NoBody()), current_db_user.id,
    )
    if existing is not None:
        return existing.response_body
    if patient.photo_file_id is None:
        raise HTTPException(404, {"code": "photo_not_found", "message": "Patient has no photo attached"})

    previous_photo_id = patient.photo_file_id
    patient.photo_file_id = None
    await db.flush()
    await _audit_photo_change(db, patient, current_db_user, previous_photo_id, None)

    response = {"status": "deleted"}
    await record_idempotent_response(db, idempotency_key, endpoint, 200, response, current_db_user.id)
    await _erase_photo(db, previous_photo_id, current_db_user, request, reason="Patient photo removed")
    return response


async def _erase_photo(
    db: AsyncSession, file_id: uuid.UUID, user: DbUser, request: Request, *, reason: str,
) -> None:
    # Last step of the request on purpose: the stored object cannot be put
    # back, so nothing that could still roll the pointer back may follow it.
    try:
        await files_service.erase_file(
            db, file_id, facility_id=user.facility_id, user_id=user.id,
            reason=reason, ip_address=client_address(request),
        )
    except files_service.FileAlreadyErased:
        pass


async def _audit_photo_change(
    db: AsyncSession,
    patient: Patient,
    user: DbUser,
    old_file_id: uuid.UUID | None,
    new_file_id: uuid.UUID | None,
) -> None:
    # File ids only: the image itself is personal data and audit_logs is append-only.
    await write_audit_log(
        db,
        facility_id=patient.facility_id,
        action=AuditAction.UPDATE,
        resource_type="patients",
        user_id=user.id,
        resource_id=patient.id,
        patient_id=patient.id,
        old_value={"photo_file_id": str(old_file_id) if old_file_id else None},
        new_value={"photo_file_id": str(new_file_id) if new_file_id else None},
    )

