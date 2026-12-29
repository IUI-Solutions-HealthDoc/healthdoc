"""Facility-safe DPDP governance APIs."""
from __future__ import annotations

import asyncio
import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentDbUser, require_roles
from app.common.db import get_db
from app.common.enums import GrievanceStatus, GrievanceType
from app.common.idempotency import (
    check_idempotency,
    hash_request_body,
    missing_idempotency_key,
    record_idempotent_response,
)
from app.dpdp import service
from app.dpdp.models import DataProtectionOfficer, PatientGrievance
from app.dpdp.schemas import (
    ConsentManagerOut,
    DpoAppointmentCreate,
    DpoCandidate,
    DpoOut,
    GrievanceCreate,
    GrievanceListOut,
    GrievanceOut,
    GrievanceTransition,
)
from app.users.directory import realm_role_members

router = APIRouter(prefix="/dpdp", tags=["dpdp"])
DbSession = Annotated[AsyncSession, Depends(get_db)]
IdempotencyHeader = Annotated[str | None, Header(alias="Idempotency-Key")]


def _require_key(value: str | None) -> str:
    if not value:
        raise missing_idempotency_key()
    return value


async def _dpos_out(db: AsyncSession, rows: list[DataProtectionOfficer]) -> list[DpoOut]:
    names = await service.staff_names(db, (row.user_id for row in rows))
    return [
        DpoOut.model_validate(row).model_copy(update={"user_name": names.get(row.user_id)})
        for row in rows
    ]


async def _grievances_out(
    db: AsyncSession, rows: list[PatientGrievance]
) -> list[GrievanceOut]:
    labels = await service.patient_labels(db, (row.patient_id for row in rows))
    out = []
    for row in rows:
        name, uhid = labels.get(row.patient_id, (None, None))
        out.append(
            GrievanceOut.model_validate(row).model_copy(
                update={"patient_name": name, "patient_uhid": uhid}
            )
        )
    return out


def _raise_resource_not_found(exc: service.ResourceNotFound) -> None:
    raise HTTPException(status_code=404, detail=exc.code) from None


@router.post(
    "/dpo",
    response_model=DpoOut,
    status_code=201,
    dependencies=[Depends(require_roles("admin"))],
)
async def appoint_dpo(
    payload: DpoAppointmentCreate,
    user: CurrentDbUser,
    db: DbSession,
    idempotency_key: IdempotencyHeader = None,
) -> DpoOut:
    key = _require_key(idempotency_key)
    endpoint = "POST /dpdp/dpo"
    request_hash = hash_request_body(payload)
    cached = await check_idempotency(db, key, endpoint, request_hash, user.id)
    if cached is not None:
        return DpoOut.model_validate(cached.response_body)
    try:
        row = await service.appoint_dpo(
            db,
            payload=payload,
            facility_id=user.facility_id,
            actor_id=user.id,
        )
    except service.ResourceNotFound as exc:
        _raise_resource_not_found(exc)
    except service.DpoNotFound:
        raise HTTPException(status_code=404, detail="dpo_not_found") from None
    except service.DpoConflict as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code}) from exc
    [response] = await _dpos_out(db, [row])
    await record_idempotent_response(
        db, key, endpoint, 201, response.model_dump(mode="json"), user.id
    )
    return response


@router.get(
    "/dpo",
    response_model=DpoOut | None,
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def get_active_dpo(user: CurrentDbUser, db: DbSession) -> DpoOut | None:
    try:
        row = await service.get_active_dpo(db, facility_id=user.facility_id)
    except service.DpoNotFound:
        return None
    [out] = await _dpos_out(db, [row])
    return out


@router.get(
    "/dpo/candidates",
    response_model=list[DpoCandidate],
    dependencies=[Depends(require_roles("admin"))],
)
async def list_dpo_candidates(user: CurrentDbUser, db: DbSession) -> list[DpoCandidate]:
    """Staff who can be appointed. Patients with a portal login and the
    platform's own accounts share the users table and were on this list."""
    not_staff = frozenset().union(
        *await asyncio.gather(
            *(realm_role_members(role) for role in ("patient", "superadmin", "monitor"))
        )
    )
    rows = await service.dpo_candidates(
        db, facility_id=user.facility_id, not_staff=not_staff
    )
    return [
        DpoCandidate(id=row.id, full_name=row.full_name, designation=row.designation)
        for row in rows
    ]


@router.get(
    "/dpo/history",
    response_model=list[DpoOut],
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def list_dpo_history(user: CurrentDbUser, db: DbSession) -> list[DpoOut]:
    rows = await service.list_dpo_history(db, facility_id=user.facility_id)
    return await _dpos_out(db, rows)


@router.post(
    "/dpo/{dpo_id}/deactivate",
    response_model=DpoOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def deactivate_dpo(
    dpo_id: uuid.UUID,
    user: CurrentDbUser,
    db: DbSession,
    idempotency_key: IdempotencyHeader = None,
) -> DpoOut:
    key = _require_key(idempotency_key)
    endpoint = f"POST /dpdp/dpo/{dpo_id}/deactivate"
    payload = DpoAppointmentCreate(user_id=user.id)
    request_hash = hash_request_body(payload)
    cached = await check_idempotency(db, key, endpoint, request_hash, user.id)
    if cached is not None:
        return DpoOut.model_validate(cached.response_body)
    try:
        row = await service.deactivate_dpo(
            db, dpo_id=dpo_id, facility_id=user.facility_id, actor_id=user.id
        )
    except service.DpoNotFound:
        raise HTTPException(status_code=404, detail="dpo_not_found") from None
    except service.DpoConflict as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code}) from exc
    [response] = await _dpos_out(db, [row])
    await record_idempotent_response(
        db, key, endpoint, 200, response.model_dump(mode="json"), user.id
    )
    return response


@router.post(
    "/grievances",
    response_model=GrievanceOut,
    status_code=201,
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def create_grievance(
    payload: GrievanceCreate,
    user: CurrentDbUser,
    db: DbSession,
    idempotency_key: IdempotencyHeader = None,
) -> GrievanceOut:
    key = _require_key(idempotency_key)
    endpoint = "POST /dpdp/grievances"
    request_hash = hash_request_body(payload)
    cached = await check_idempotency(db, key, endpoint, request_hash, user.id)
    if cached is not None:
        return GrievanceOut.model_validate(cached.response_body)
    try:
        row = await service.create_grievance(
            db,
            payload=payload,
            facility_id=user.facility_id,
            actor_id=user.id,
        )
    except service.ResourceNotFound as exc:
        _raise_resource_not_found(exc)
    [response] = await _grievances_out(db, [row])
    await record_idempotent_response(
        db, key, endpoint, 201, response.model_dump(mode="json"), user.id
    )
    return response


@router.get(
    "/grievances",
    response_model=GrievanceListOut,
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def list_grievances(
    user: CurrentDbUser,
    db: DbSession,
    patient_id: uuid.UUID | None = None,
    grievance_type: GrievanceType | None = None,
    grievance_status: GrievanceStatus | None = Query(default=None, alias="status"),
    due_before: datetime | None = None,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
) -> GrievanceListOut:
    rows, total = await service.list_grievances(
        db,
        facility_id=user.facility_id,
        patient_id=patient_id,
        grievance_type=grievance_type.value if grievance_type else None,
        status=grievance_status.value if grievance_status else None,
        due_before=due_before,
        page=page,
        page_size=page_size,
    )
    return GrievanceListOut(
        items=await _grievances_out(db, rows),
        page=page,
        page_size=page_size,
        total=total,
    )


@router.get(
    "/grievances/{grievance_id}",
    response_model=GrievanceOut,
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def get_grievance(
    grievance_id: uuid.UUID, user: CurrentDbUser, db: DbSession
) -> GrievanceOut:
    try:
        row = await service.get_grievance(
            db, grievance_id=grievance_id, facility_id=user.facility_id
        )
    except service.GrievanceNotFound:
        raise HTTPException(status_code=404, detail="grievance_not_found") from None
    [out] = await _grievances_out(db, [row])
    return out


@router.post(
    "/grievances/{grievance_id}/transition",
    response_model=GrievanceOut,
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def transition_grievance(
    grievance_id: uuid.UUID,
    payload: GrievanceTransition,
    user: CurrentDbUser,
    db: DbSession,
    idempotency_key: IdempotencyHeader = None,
) -> GrievanceOut:
    key = _require_key(idempotency_key)
    endpoint = f"POST /dpdp/grievances/{grievance_id}/transition"
    request_hash = hash_request_body(payload)
    cached = await check_idempotency(db, key, endpoint, request_hash, user.id)
    if cached is not None:
        return GrievanceOut.model_validate(cached.response_body)
    try:
        row = await service.transition_grievance(
            db,
            grievance_id=grievance_id,
            payload=payload,
            facility_id=user.facility_id,
            actor_id=user.id,
        )
    except service.GrievanceNotFound:
        raise HTTPException(status_code=404, detail="grievance_not_found") from None
    except service.ResourceNotFound as exc:
        _raise_resource_not_found(exc)
    except service.GrievanceConflict as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code}) from exc
    [response] = await _grievances_out(db, [row])
    await record_idempotent_response(
        db, key, endpoint, 200, response.model_dump(mode="json"), user.id
    )
    return response


@router.get(
    "/consent-managers",
    response_model=list[ConsentManagerOut],
    # Read-only at the facility level: consent_managers is a platform-wide
    # registry managed exclusively by superadmin under /platform/consent-managers.
    # Auditors and facility admins can read the active register here without
    # modifying entries relied on by other facilities.
    dependencies=[Depends(require_roles("admin", "auditor"))],
)
async def list_consent_managers(
    user: CurrentDbUser,
    db: DbSession,
    is_active: bool | None = None,
) -> list[ConsentManagerOut]:
    # The registry is global, but reading the resolved caller keeps the route
    # fail-closed and makes the authenticated facility boundary explicit.
    _ = user.facility_id
    rows = await service.list_consent_managers(db, is_active=is_active)
    return [ConsentManagerOut.model_validate(row) for row in rows]
