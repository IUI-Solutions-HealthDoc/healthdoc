"""
Service functions for the files module.

Repo path: backend/app/files/service.py

B7-W6-01: MinIO file APIs -- upload/download, pre-signed URLs, metadata +
access log.

VALIDATION (§4A.4, "the presigned-URL XSS path") is the load-bearing part
of this file: allow-list by SNIFFED magic bytes, never the client-supplied
Content-Type or filename extension. An HTML file uploaded as "report.jpg"
and later served from a presigned URL is stored XSS against staff
sessions -- the sniff is what stops that, not a filename check.

MinIO upload happens BEFORE the Postgres insert, and the two are not
transactional with each other (different systems). If the DB insert fails
after a successful MinIO PUT, the object is orphaned in MinIO with no
FileRecord pointing at it -- a known, already-flagged gap (see
app/files/models.py's docstring: "No retention/cleanup path for orphaned
MinIO objects on delete"), not something this ticket fixes.

AUDIT: files.facility_id is a real, NOT NULL column (unlike consent_records),
so this COULD use listeners.py's automatic __audit_resource_type__ opt-in --
not done here. Wiring that up means editing app/audit/listeners.py's shared
AUDITABLE_MODULE_PREFIXES allowlist, a file this PR doesn't touch; uses the
same manual audited_mutation() path consent's service.py uses instead.

file_access_log is a SEPARATE table from audit_logs. Upload and erasure go
through audited_mutation() because they change state; view/download-url write
ONLY a file_access_log row because reads don't get an audit_logs row anywhere
else in this codebase either (consent's access_log.py writes data_access_log,
not audit_logs, for the same reason).

NOT BUILT HERE, ON PURPOSE: log-even-on-a-later-403 for file_access_log.
consent's data_access_log needed that because a route could be rejected by
a dependency AFTER the log write was requested (denials matter for DPDP).
Every route here has exactly one gate (require_roles, first and only
dependency) -- there's no "logged the attempt, then something else 403'd"
window to protect against, so file_access_log rows are written inline,
same session, no separate SessionLocal/fallback-file machinery. Flagging
this as a deliberate scope cut, not an oversight, in case a future route
adds a second gate and reopens that gap.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import uuid
from collections.abc import Collection
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, UploadFile
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import audited_mutation
from app.common.config import get_settings
from app.common.enums import FileAction, ScanStatus
from app.files.minio_client import ensure_bucket, get_download_client, get_minio_client
from app.files.models import FileAccessLog, FileRecord
from app.files.scanner import require_clean
from app.patients.models import Patient

MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024  # §4A.4: matches nginx client_max_body_size
PRESIGNED_URL_EXPIRY_SECONDS = 300  # short-lived, per schema doc §7

# Sniffed magic bytes -> content_type. §4A.4's exact allow-list, in this
# order deliberately: DICOM's signature sits at offset 128, not 0, so it's
# checked separately from the three offset-0 signatures.
_SIGNATURES_AT_START: dict[bytes, str] = {
    b"\xff\xd8\xff": "image/jpeg",
    b"\x89PNG\r\n\x1a\n": "image/png",
    b"%PDF-": "application/pdf",
}
#: No photograph or scan contains these. An image that does is also a web page.
_MARKUP_IN_IMAGE = (b"<script", b"<!doctype html")
_DICOM_PREAMBLE_LEN = 128
_DICOM_MAGIC = b"DICM"


def sniff_content_type(data: bytes) -> str | None:
    """Returns the real content_type from the file's own bytes, or None
    if it doesn't match anything on the §4A.4 allow-list. Never trust
    the client-supplied Content-Type or filename extension for this --
    that's exactly the check an XSS-via-upload attack is designed to
    defeat."""
    for signature, content_type in _SIGNATURES_AT_START.items():
        if data.startswith(signature):
            if content_type.startswith("image/") and any(m in data.lower() for m in _MARKUP_IN_IMAGE):
                return None
            return content_type
    if (
        len(data) >= _DICOM_PREAMBLE_LEN + len(_DICOM_MAGIC)
        and data[_DICOM_PREAMBLE_LEN:_DICOM_PREAMBLE_LEN + len(_DICOM_MAGIC)] == _DICOM_MAGIC
    ):
        return "application/dicom"
    return None


def _object_key(*, facility_id: uuid.UUID, owner_module: str | None, file_id: uuid.UUID, content_type: str) -> str:
    ext = {
        "image/jpeg": ".jpg", "image/png": ".png",
        "application/pdf": ".pdf", "application/dicom": ".dcm",
    }[content_type]
    return f"{facility_id}/{owner_module or 'general'}/{file_id}{ext}"


async def upload_file(
    db: AsyncSession,
    *,
    upload: UploadFile,
    facility_id: uuid.UUID,
    uploaded_by: uuid.UUID,
    owner_module: str | None,
    patient_id: uuid.UUID | None,
    sensitivity: str,
    ip_address: str | None,
) -> FileRecord:
    data = await upload.read()
    if not data:
        raise HTTPException(422, "Empty file")
    if len(data) > MAX_FILE_SIZE_BYTES:
        raise HTTPException(413, f"File exceeds the {MAX_FILE_SIZE_BYTES} byte limit")

    content_type = sniff_content_type(data)
    if content_type is None:
        raise HTTPException(
            422,
            "File content does not match an allowed type "
            "(image/jpeg, image/png, application/pdf, application/dicom)",
        )

    if patient_id is not None:
        # files.patient_id is a real FK (RESTRICT) -- without this check
        # a bad id surfaces as an unhandled IntegrityError/500, and a
        # valid patient from a DIFFERENT facility would be silently
        # linked (the FK alone can't express "same facility").
        #
        # A column-scoped select, not db.get(Patient, ...): a full ORM
        # load selects every mapped column, including row_version (from
        # Patient's Versioned mixin) -- which 0006_patients.py never
        # actually creates. That drift is in app/patients/, not this
        # module; selecting only what this check needs avoids it rather
        # than fixing someone else's migration.
        patient_row = (
            await db.execute(
                select(Patient.facility_id).where(Patient.id == patient_id)
            )
        ).first()
        if patient_row is None or patient_row.facility_id != facility_id:
            raise HTTPException(404, "Patient not found")

    scan_status = await require_clean(data, facility_id=facility_id, user_id=uploaded_by)
    sha256 = hashlib.sha256(data).hexdigest()
    file_id = uuid.uuid4()
    object_key = _object_key(
        facility_id=facility_id, owner_module=owner_module, file_id=file_id, content_type=content_type
    )
    bucket = get_settings().minio_bucket_files

    def _put() -> None:
        ensure_bucket(bucket)
        get_minio_client().put_object(
            bucket, object_key, io.BytesIO(data), length=len(data), content_type=content_type,
        )

    # Blocking MinIO SDK call -- off the event loop, see module docstring.
    await asyncio.to_thread(_put)

    async with audited_mutation(
        db,
        facility_id=facility_id,
        action=AuditAction.CREATE,
        resource_type="files",
        user_id=uploaded_by,
        patient_id=patient_id,
        ip_address=ip_address,
    ) as audit:
        record = FileRecord(
            id=file_id,
            bucket=bucket,
            object_key=object_key,
            original_name=upload.filename,
            content_type=content_type,
            size_bytes=len(data),
            sha256=sha256,
            owner_module=owner_module,
            facility_id=facility_id,
            patient_id=patient_id,
            uploaded_by=uploaded_by,
            sensitivity=sensitivity,
            scan_status=scan_status.value,
        )
        db.add(record)
        await db.flush()
        await db.refresh(record)

        audit.resource_id = record.id
        audit.new_value = {"content_type": content_type, "size_bytes": len(data), "sha256": sha256,
                           "scan_status": scan_status.value}

        db.add(
            FileAccessLog(
                file_id=record.id, user_id=uploaded_by, action=FileAction.UPLOAD.value,
                ip_address=ip_address,
            )
        )
        await db.flush()

    return record


#: Upload values the API accepts. `sensitive` is clinical material (external
#: result reports); `normal` is everything else a desk may handle, such as a
#: registration photo.
UPLOAD_SENSITIVITIES = frozenset({"normal", "sensitive"})

#: Roles that may read a file at each sensitivity. A sensitivity missing from
#: this map is readable by nobody: an unrecognised label on a legacy row fails
#: closed instead of falling back to the widest audience.
_READERS_BY_SENSITIVITY: dict[str, frozenset[str]] = {
    "normal": frozenset(
        {"receptionist", "nurse", "doctor", "lab_tech", "radiology_tech", "pharmacist", "admin"}
    ),
    "sensitive": frozenset({"nurse", "doctor", "lab_tech", "radiology_tech", "admin"}),
}


def may_read_sensitivity(sensitivity: str, roles: Collection[str]) -> bool:
    return bool(_READERS_BY_SENSITIVITY.get(sensitivity, frozenset()) & set(roles))


async def get_file_record(
    db: AsyncSession,
    file_id: uuid.UUID,
    *,
    facility_id: uuid.UUID,
    reader_roles: Collection[str] | None = None,
) -> FileRecord:
    """One file row in the caller's facility.

    `reader_roles` is the caller's roles when the read is on their behalf;
    internal callers that already gate by route (erasure, patient photo) pass
    None. A file the caller may not read answers 404 like a missing one, so
    the sensitivity of a file id cannot be probed.
    """
    record = await db.get(FileRecord, file_id)
    if record is None or record.facility_id != facility_id:
        # Same "don't leak a different facility's row exists" shape as
        # consent's get_consent_record -- 404 either way.
        raise HTTPException(404, "File not found")
    if reader_roles is not None and not may_read_sensitivity(record.sensitivity, reader_roles):
        raise HTTPException(404, "File not found")
    return record


async def record_view_access(
    db: AsyncSession, file_id: uuid.UUID, *, user_id: uuid.UUID, ip_address: str | None
) -> None:
    db.add(FileAccessLog(file_id=file_id, user_id=user_id, action=FileAction.VIEW.value, ip_address=ip_address))
    await db.flush()


async def get_download_url(
    db: AsyncSession,
    file_id: uuid.UUID,
    *,
    facility_id: uuid.UUID,
    user_id: uuid.UUID,
    ip_address: str | None,
    reader_roles: Collection[str] | None = None,
) -> str:
    record = await get_file_record(db, file_id, facility_id=facility_id, reader_roles=reader_roles)

    # 410, not 404. The file existed and was lawfully destroyed, and the caller
    # is already authorised to know that — GET /files/{id} returns the tombstone
    # with erased_at and the reason. Answering 404 would claim it never existed,
    # which contradicts the metadata read and makes the access log impossible to
    # reconcile against what users were told.
    #
    # Guarded here rather than in get_file_record because erase_file() calls
    # that helper and has to be able to see an already-erased row.
    if record.is_erased:
        raise HTTPException(
            410,
            "File erased under a data-protection request; its content no longer exists.",
        )
    if record.scan_status == ScanStatus.INFECTED.value:
        raise HTTPException(409, INFECTED_FILE)

    def _presign() -> str:
        return get_download_client().presigned_get_object(
            record.bucket, record.object_key, expires=timedelta(seconds=PRESIGNED_URL_EXPIRY_SECONDS),
        )

    url = await asyncio.to_thread(_presign)

    db.add(FileAccessLog(file_id=file_id, user_id=user_id, action=FileAction.DOWNLOAD.value, ip_address=ip_address))
    await db.flush()

    return url



#: A file stored before scanning began can be found infected later.
INFECTED_FILE = {
    "code": "file_infected",
    "message": "This file contains malware and cannot be opened. Tell your IT team.",
}


class FileContentUnavailable(Exception):
    """The stored bytes are missing, oversized, or no longer match the upload."""


async def read_file_bytes(record: FileRecord, *, max_bytes: int) -> bytes:
    """The exact bytes uploaded, or FileContentUnavailable.

    For sending a file onward (ABDM transfer), never for display. The SHA-256
    taken at upload is checked, so a replaced or corrupted object is refused
    rather than shared; the size cap is checked before the object is read."""
    if record.is_erased or not record.object_key or not record.sha256:
        raise FileContentUnavailable("The file has been erased")
    if record.scan_status == ScanStatus.INFECTED.value:
        raise FileContentUnavailable("The file contains malware")
    if record.size_bytes is None or not 0 < record.size_bytes <= max_bytes:
        raise FileContentUnavailable("The file exceeds the size allowed for sharing")

    def _get() -> bytes:
        response = get_minio_client().get_object(record.bucket, record.object_key)
        try:
            return response.read(max_bytes + 1)
        finally:
            response.close()
            response.release_conn()

    # Blocking MinIO SDK call -- off the event loop, as on upload.
    data = await asyncio.to_thread(_get)
    if len(data) > max_bytes or hashlib.sha256(data).hexdigest() != record.sha256:
        raise FileContentUnavailable("The stored file no longer matches its upload")
    return data

class FileAlreadyErased(Exception):
    """Erasure is idempotent in intent but not silently repeatable.

    A second erasure has nothing left to destroy, and pretending it succeeded
    would let a caller believe they had erased something they had not — the
    first erasure may have been of a different file entirely.
    """


async def erase_file(
    db: AsyncSession,
    file_id: uuid.UUID,
    *,
    facility_id: uuid.UUID,
    user_id: uuid.UUID,
    reason: str,
    ip_address: str | None,
) -> FileRecord:
    """Destroy the bytes; keep the row and the access trail (#368).

    ORDER MATTERS. The tombstone, audit row and access-log row are written
    first but NOT committed; the MinIO object is removed last, inside the same
    savepoint. Both halves of a failure stay honest:

      * the removal raises -> the savepoint rolls back, so no row claims the
        data is gone while the object is still in the bucket;
      * the database refuses the tombstone -> the object was never touched.
        Removing it first destroyed the bytes and then lost the evidence that
        anyone had asked for it.

    Removal is idempotent in MinIO, so a file whose object already went (the
    old order could do that) can simply be erased again.

    The row is never deleted: file_access_log.file_id is NOT NULL with
    ondelete=RESTRICT, so deleting it would mean deleting the record of who read
    the file. DPDP requires destroying the personal data, not the evidence that
    processing happened, and NABH requires the access record be kept.
    """
    record = await get_file_record(db, file_id, facility_id=facility_id)
    if record.is_erased:
        raise FileAlreadyErased

    bucket, object_key = record.bucket, record.object_key

    def _remove() -> None:
        get_minio_client().remove_object(bucket, object_key)

    async with db.begin_nested():
        await _tombstone(
            db, record, facility_id=facility_id, user_id=user_id, reason=reason, ip_address=ip_address
        )
        await asyncio.to_thread(_remove)

    # updated_at is written by the database, so it is expired after the flush;
    # serialising the record without this reads it outside the async context.
    await db.refresh(record)
    return record


async def _tombstone(
    db: AsyncSession,
    record: FileRecord,
    *,
    facility_id: uuid.UUID,
    user_id: uuid.UUID,
    reason: str,
    ip_address: str | None,
) -> None:
    async with audited_mutation(
        db,
        facility_id=facility_id,
        action=AuditAction.ERASE,
        resource_type="files",
        user_id=user_id,
        patient_id=record.patient_id,
        ip_address=ip_address,
    ) as audit:
        record.erased_at = datetime.now(UTC)
        record.erased_by = user_id
        record.erasure_reason = reason
        # Cleared because each is itself personal data or a means of confirming it:
        # original_name routinely carries the patient's name, and sha256 would let
        # anyone holding a suspected copy prove it was this file.
        record.object_key = None
        record.sha256 = None
        record.original_name = None

        audit.resource_id = record.id
        # Do not copy the filename, object key, or digest into the permanent
        # audit ledger: retaining them there would defeat the erasure itself.
        audit.old_value = {"erased_at": None, "content_present": True}
        audit.new_value = {
            "erased_at": record.erased_at.isoformat(),
            "content_present": False,
        }
        audit.reason = reason

        db.add(
            FileAccessLog(
                file_id=record.id,
                user_id=user_id,
                action=FileAction.ERASE.value,
                ip_address=ip_address,
            )
        )
        await db.flush()
