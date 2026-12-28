"""files module router — B7-W6-01, MinIO file APIs.

Any staff role may attach and open the files its work needs. The front desk is
narrower: it handles registration and consent papers, so an order's attachment
answers it as if the file did not exist (service.may_use_module).
"""
import hashlib
import uuid

from fastapi import APIRouter, Depends, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentDbUser, require_roles
from app.common.client_address import client_address
from app.common.db import get_db
from app.common.idempotency import (
    RequiredIdempotencyKey,
    check_idempotency,
    hash_request_body,
    record_idempotent_response,
)
from app.files import service
from app.files.schemas import FileDownloadUrlOut, FileEraseRequest, FileOut

router = APIRouter(prefix="/files", tags=["files"])

_FILE_ROLES = ("receptionist", "nurse", "doctor", "lab_tech", "radiology_tech", "pharmacist", "admin")

#: owner_module becomes part of the MinIO object key, so a free-text value
#: would let a client choose the storage path. Only modules that actually
#: attach files through this route are accepted.
_OWNER_MODULES = frozenset({"patients", "orders", "consent"})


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
    return {"module": "files", "status": "stub"}


class _UploadFingerprint(BaseModel):
    """What makes two uploads the same request: the bytes and where they go."""

    owner_module: str
    patient_id: uuid.UUID | None
    sensitivity: str
    filename: str | None
    sha256: str


async def _digest(upload: UploadFile) -> str:
    digest = hashlib.sha256()
    while chunk := await upload.read(1024 * 1024):
        digest.update(chunk)
    await upload.seek(0)
    return digest.hexdigest()


@router.post(
    "/upload",
    response_model=FileOut,
    status_code=201,
    dependencies=[Depends(require_roles(*_FILE_ROLES))],
)
async def upload_file(
    request: Request,
    user: CurrentDbUser,
    idempotency_key: RequiredIdempotencyKey,
    upload: UploadFile,
    owner_module: str | None = Form(default=None),
    patient_id: uuid.UUID | None = Form(default=None),
    sensitivity: str = Form(default="normal"),
    db: AsyncSession = Depends(get_db),
) -> FileOut:
    if owner_module not in _OWNER_MODULES:
        raise HTTPException(
            422,
            {
                "code": "invalid_owner_module",
                "message": f"owner_module must be one of: {', '.join(sorted(_OWNER_MODULES))}",
            },
        )
    if not service.may_use_module(owner_module, user.roles):
        raise HTTPException(
            403,
            {
                "code": "owner_module_not_permitted",
                "message": "Reception can attach registration and consent papers only",
            },
        )
    if sensitivity not in service.UPLOAD_SENSITIVITIES:
        raise HTTPException(
            422,
            {
                "code": "invalid_sensitivity",
                "message": f"sensitivity must be one of: {', '.join(sorted(service.UPLOAD_SENSITIVITIES))}",
            },
        )
    # Refused rather than stored: an uploader who could not read the file back
    # would be creating a record nobody at their desk can review or correct.
    if not service.may_read_sensitivity(sensitivity, user.roles):
        raise HTTPException(
            403,
            {
                "code": "sensitivity_not_permitted",
                "message": "Your role cannot upload files at this sensitivity",
            },
        )
    # A retry after a lost reply used to leave a second copy on the chart.
    endpoint = "POST /files/upload"
    fingerprint = _UploadFingerprint(
        owner_module=owner_module, patient_id=patient_id, sensitivity=sensitivity,
        filename=upload.filename, sha256=await _digest(upload),
    )
    cached = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(fingerprint), user.id
    )
    if cached is not None:
        return FileOut.model_validate(cached.response_body)
    record = await service.upload_file(
        db,
        upload=upload,
        facility_id=user.facility_id,
        uploaded_by=user.id,
        owner_module=owner_module,
        patient_id=patient_id,
        sensitivity=sensitivity,
        ip_address=client_address(request),
    )
    result = FileOut.model_validate(record)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 201, result.model_dump(mode="json"), user.id
    )
    return result


@router.get(
    "/{file_id}",
    response_model=FileOut,
    dependencies=[Depends(require_roles(*_FILE_ROLES))],
)
async def get_file(
    file_id: uuid.UUID, request: Request, user: CurrentDbUser, db: AsyncSession = Depends(get_db)
) -> FileOut:
    record = await service.get_file_record(
        db, file_id, facility_id=user.facility_id, reader_roles=user.roles
    )
    await service.record_view_access(db, file_id, user_id=user.id, ip_address=client_address(request))
    return FileOut.model_validate(record)


@router.get(
    "/{file_id}/download-url",
    response_model=FileDownloadUrlOut,
    dependencies=[Depends(require_roles(*_FILE_ROLES))],
)
async def get_file_download_url(
    file_id: uuid.UUID, request: Request, user: CurrentDbUser, db: AsyncSession = Depends(get_db)
) -> FileDownloadUrlOut:
    url = await service.get_download_url(
        db,
        file_id,
        facility_id=user.facility_id,
        user_id=user.id,
        ip_address=client_address(request),
        reader_roles=user.roles,
    )
    return FileDownloadUrlOut(url=url, expires_in_seconds=service.PRESIGNED_URL_EXPIRY_SECONDS)


@router.post(
    "/{file_id}/erase",
    response_model=FileOut,
    dependencies=[Depends(require_roles("admin"))],
)
async def erase_file(
    file_id: uuid.UUID,
    payload: FileEraseRequest,
    request: Request,
    user: CurrentDbUser,
    idempotency_key: RequiredIdempotencyKey,
    db: AsyncSession = Depends(get_db),
) -> FileOut:
    """Destroy a file's contents under a data-protection request (#368).

    POST, not DELETE. The row is not deleted and never will be — DELETE would
    describe the wrong operation and would invite a client to expect 204 and an
    absent resource afterwards. What actually happens is a tombstone: the bytes
    go, the row and its access trail stay, and this returns the tombstone so the
    caller can see erased_at and the reason they just recorded.

    admin-only. Erasure is a data-controller decision, not clinical work, and
    the roles that may READ a file are deliberately not the roles that may
    destroy one.
    """
    endpoint = "POST /files/erase"
    cached = await check_idempotency(
        db, idempotency_key, endpoint, hash_request_body(payload, file_id), user.id
    )
    if cached is not None:
        return FileOut.model_validate(cached.response_body)
    try:
        record = await service.erase_file(
            db,
            file_id,
            facility_id=user.facility_id,
            user_id=user.id,
            reason=payload.reason,
            ip_address=client_address(request),
        )
    except service.FileAlreadyErased:
        raise HTTPException(409, "File has already been erased") from None
    result = FileOut.model_validate(record)
    await record_idempotent_response(
        db, idempotency_key, endpoint, 200, result.model_dump(mode="json"), user.id
    )
    return result
