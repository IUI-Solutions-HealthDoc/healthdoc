"""HIU (M3) behaviour: ask for consent, hold the artefact, open what arrives.

THE KEY LIFECYCLE IS THE INTERESTING PART
-----------------------------------------
Everything else here is a state machine over rows. The part worth reviewing is
what happens to the ephemeral private key between `begin_hi_request()` and
`receive_bundle()`:

    begin_hi_request   generate keypair -> send public half -> store private
                       half encrypted, bound to this row, with an expiry
    receive_bundle     decrypt with it, verify, store the fact
    complete_request   clear it

The key is encrypted with `encrypt_pii`'s associated_data bound to the request
id. That is not ceremony: without binding, a private-key blob lifted from one
request row and pasted into another decrypts cleanly, because GCM authenticates
bytes and not which row they came from. Bound, the paste fails.

`key_expires_at` exists so an abandoned request cannot leave a usable private
key in the database indefinitely. A transfer that arrives after it is refused
rather than opened — late data is a failed transfer to retry, not a reason to
keep key material alive forever.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.models import AuditLog
from app.common.security import current_aes_key_version, decrypt_pii, encrypt_pii
from app.integrations.abdm import curve25519, hi_crypto
from app.integrations.abdm.hiu import records, requester
from app.integrations.abdm.hiu.models import (
    AbdmConsentRequest,
    AbdmHiuConsentArtefact,
    AbdmHiuHealthInformationRequest,
    AbdmReceivedBundle,
)

log = logging.getLogger("healthdoc.abdm.hiu")

#: How long a published public key stays openable. Long enough for a HIP to
#: assemble a real record set, short enough that an abandoned request stops
#: being a live key. Not a setting yet — make it one when a real sandbox
#: transfer shows what the gateway actually takes.
KEY_LIFETIME = timedelta(hours=12)


class HiuError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _aad(request_id: uuid.UUID) -> bytes:
    """Binds a private-key blob to the one row entitled to it."""
    return f"abdm-hiu-hi-request:{request_id}".encode()


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


async def create_consent_request(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    patient_id: uuid.UUID | None,
    abha_address: str,
    purpose_code: str,
    hi_types: list[str],
    date_range_from: datetime,
    date_range_to: datetime,
    requested_expiry: datetime,
    created_by: uuid.UUID,
    request_id: uuid.UUID | None = None,
) -> AbdmConsentRequest:
    """Record the ask. The gateway call is the caller's next step.

    Written before the gateway is contacted, deliberately: if the call fails we
    still hold evidence that this facility asked for this person's records,
    which is the thing a patient complaint is about.
    """
    from app.integrations.abdm.hiu.gateway import PURPOSES, REQUESTABLE_HI_TYPES

    if purpose_code not in PURPOSES:
        # Refused here so that a purpose we cannot put to the patient never
        # enters our own consent history.
        raise HiuError("invalid_purpose", f"Unknown ABDM purpose code {purpose_code!r}")
    if not hi_types:
        raise HiuError("no_hi_types", "At least one health-information type is required")
    if date_range_to < date_range_from:
        raise HiuError("invalid_range", "The requested period ends before it starts")
    from app.patients.models import Patient

    if not set(hi_types).issubset(REQUESTABLE_HI_TYPES):
        raise HiuError("unsupported_hi_type", "This record type is not supported")
    if _aware(requested_expiry) <= datetime.now(UTC):
        raise HiuError("invalid_expiry", "Consent expiry must be in the future")
    patient = await db.get(Patient, patient_id) if patient_id else None
    if (
        patient is None
        or patient.facility_id != facility_id
        or patient.deleted_at is not None
        or patient.merged_into_patient_id is not None
        or patient.abha_linked_at is None
        or patient.abha_address != abha_address
    ):
        raise HiuError("patient_binding_required", "Select a patient with a verified ABHA address")

    from app.users.models import User

    try:
        snapshot = requester.from_staff(await db.get(User, created_by), facility_id)
    except requester.RequesterUnavailable as exc:
        raise HiuError(
            "abdm_requester_required",
            "Ask the facility administrator to verify your name, registration number, "
            "identifier type and registry URI before requesting ABDM records.",
        ) from exc

    row = AbdmConsentRequest(
        id=request_id or uuid.uuid4(),
        facility_id=facility_id,
        patient_id=patient_id,
        abha_address=abha_address,
        purpose_code=purpose_code,
        hi_types=hi_types,
        date_range_from=date_range_from,
        date_range_to=date_range_to,
        requested_expiry=requested_expiry,
        requester_snapshot=snapshot,
        status="requested",
        created_by=created_by,
    )
    db.add(row)
    await db.flush()
    return row


async def record_artefact(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    consent_request: AbdmConsentRequest,
    artefact_id: str,
    status: str,
    hi_types: list[str],
    date_range_from: datetime | None,
    date_range_to: datetime | None,
    expires_at: datetime | None,
    raw: dict,
) -> AbdmHiuConsentArtefact:
    """Store a granted or revoked artefact against the request that asked."""
    if status not in ("granted", "revoked", "expired"):
        raise HiuError("unknown_status", f"Unrecognised artefact status {status!r}")
    if consent_request.facility_id != facility_id:
        raise HiuError("consent_scope_mismatch", "Consent request is unavailable")

    existing = (
        await db.execute(
            select(AbdmHiuConsentArtefact)
            .where(AbdmHiuConsentArtefact.consent_artefact_id == artefact_id)
            .with_for_update()
        )
    ).scalar_one_or_none()

    if existing is not None:
        if existing.facility_id != facility_id or existing.consent_request_id != consent_request.id:
            raise HiuError("consent_scope_mismatch", "Consent artefact is unavailable")
        if existing.status in {"revoked", "expired"} and status == "granted":
            raise HiuError(f"consent_{existing.status}", "An ended artefact cannot be re-granted")
        if status == "granted" and not hi_types and existing.expires_at is not None:
            # A repeated announcement is not a fetched artefact. Do not erase
            # the already-fetched scope and strand an active transfer.
            return existing
        existing.status = status
        if status == "granted":
            existing.hi_types = hi_types
            existing.date_range_from = date_range_from
            existing.date_range_to = date_range_to
            existing.expires_at = expires_at
            existing.raw_artefact = raw
        if status != "granted":
            # A revoked artefact must stop authorising in-flight requests too,
            # not merely future ones.
            await _expire_open_requests(db, artefact_row_id=existing.id)
        return existing

    artefact = AbdmHiuConsentArtefact(
        id=uuid.uuid4(),
        facility_id=facility_id,
        consent_request_id=consent_request.id,
        consent_artefact_id=artefact_id,
        status=status,
        hi_types=hi_types,
        date_range_from=date_range_from,
        date_range_to=date_range_to,
        expires_at=expires_at,
        raw_artefact=raw,
    )
    db.add(artefact)
    if consent_request.status == "requested":
        consent_request.status = status
    await db.flush()
    return artefact


async def _expire_open_requests(db: AsyncSession, *, artefact_row_id: uuid.UUID) -> None:
    rows = (
        (
            await db.execute(
                select(AbdmHiuHealthInformationRequest)
                .where(
                    AbdmHiuHealthInformationRequest.artefact_id == artefact_row_id,
                    AbdmHiuHealthInformationRequest.status.in_(
                        ("requested", "acknowledged", "partial")
                    ),
                )
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    for row in rows:
        row.status = "expired"
        row.failure_reason = "Consent artefact was revoked while this request was open"
        _clear_key(row)


async def end_consent_request(db: AsyncSession, request: AbdmConsentRequest) -> None:
    """A request-wide terminal notification need not enumerate every artefact."""
    if request.status not in {"revoked", "expired", "denied", "failed"}:
        return
    artefacts = (
        (
            await db.execute(
                select(AbdmHiuConsentArtefact)
                .where(
                    AbdmHiuConsentArtefact.facility_id == request.facility_id,
                    AbdmHiuConsentArtefact.consent_request_id == request.id,
                )
                .order_by(AbdmHiuConsentArtefact.id)
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    for artefact in artefacts:
        if artefact.status != "revoked":
            artefact.status = "revoked" if request.status == "revoked" else "expired"
        await _expire_open_requests(db, artefact_row_id=artefact.id)


async def status_times(
    db: AsyncSession, *, facility_id: uuid.UUID, request_ids: list[uuid.UUID]
) -> dict[uuid.UUID, dict[str, datetime]]:
    """When each consent request first reached each status.

    NHA's M3 cases want the time of every decision on screen. The audit trail
    already records each change in the transaction that makes it, so it answers
    for consents decided before this was asked, and cannot disagree with itself.
    """
    times: dict[uuid.UUID, dict[str, datetime]] = {ident: {} for ident in request_ids}
    if not request_ids:
        return times
    rows = await db.execute(
        select(AuditLog.resource_id, AuditLog.created_at, AuditLog.new_value)
        .where(
            AuditLog.facility_id == facility_id,
            AuditLog.resource_type == AbdmConsentRequest.__audit_resource_type__,
            AuditLog.resource_id.in_(request_ids),
        )
        .order_by(AuditLog.created_at)
    )
    for ident, at, changed in rows.all():
        status = (changed or {}).get("status")
        if status:
            times[ident].setdefault(status, _aware(at))
    return times


def current_status(
    request: AbdmConsentRequest,
    artefacts: list[AbdmHiuConsentArtefact],
    times: dict[str, datetime],
    *,
    now: datetime,
) -> tuple[str, datetime | None]:
    """The status to show, and when it took effect.

    An expiry is known in advance, so it does not wait for NHA's EXPIRED
    notice, which can come late or not at all (HIU_FLOW_301). What binds is the
    expiry the patient granted, which may not be the one we asked for.
    """
    if request.status not in {"requested", "granted", "expired"}:
        return request.status, times.get(request.status)
    granted = [_aware(a.expires_at) for a in artefacts if a.expires_at is not None]
    expiry = max(granted) if granted else _aware(request.requested_expiry)
    if request.status == "expired":
        return "expired", min(expiry, times.get("expired", expiry))
    if expiry <= now:
        return "expired", expiry
    return request.status, times.get(request.status)


def _clear_key(row: AbdmHiuHealthInformationRequest) -> None:
    """Drop key material. Both columns together — the CHECK requires it."""
    row.private_key_encrypted = None
    row.key_version = None


async def begin_hi_request(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    artefact: AbdmHiuConsentArtefact,
    created_by: uuid.UUID,
    now: datetime | None = None,
    request_id: uuid.UUID | None = None,
) -> tuple[AbdmHiuHealthInformationRequest, dict]:
    """Mint key material for a data request and persist the private half safely.

    Returns the row and the key-material block to send to the gateway. The
    private key is in the row (encrypted), never in the returned block —
    `to_wire()` is what guarantees that and it is tested.
    """
    now = now or datetime.now(UTC)

    if artefact.status != "granted" or artefact.facility_id != facility_id:
        raise HiuError("consent_not_valid", "The consent artefact is not in a granted state")
    expires_at = _aware(artefact.expires_at)
    if expires_at is None or expires_at <= now:
        raise HiuError("consent_expired", "The consent artefact has expired")

    material = hi_crypto.generate_key_material()

    # The id is assigned here rather than left to the column's server default,
    # because the private key is bound to it: the blob has to be encrypted
    # against an id that already exists, and the row has to be written with the
    # blob already in it. Insert-then-update would need the id to come back
    # from the database first — one more round trip and one more failure mode,
    # and a failure mode the SQLite test fixture actually hits, so that shape
    # would be untestable as well as slower.
    request_id = request_id or uuid.uuid4()
    version = current_aes_key_version()

    row = AbdmHiuHealthInformationRequest(
        id=request_id,
        facility_id=facility_id,
        artefact_id=artefact.id,
        status="requested",
        public_key_b64=material.public_key_b64,
        nonce_b64=material.nonce_b64,
        key_expires_at=now + KEY_LIFETIME,
        created_by=created_by,
        private_key_encrypted=encrypt_pii(
            curve25519.serialize(material.private_key),
            key_version=version,
            associated_data=_aad(request_id),
        ),
        # Stored alongside the blob (which already embeds it) so a rotation
        # report can find in-flight requests without decrypting every one.
        key_version=version,
    )
    db.add(row)
    await db.flush()

    return row, material.to_wire()


def _load_private_key(row: AbdmHiuHealthInformationRequest):
    if row.private_key_encrypted is None:
        raise HiuError("key_unavailable", "This request no longer holds key material")
    encoded = decrypt_pii(row.private_key_encrypted, associated_data=_aad(row.id))
    try:
        return curve25519.deserialize(encoded)
    except curve25519.CurveError as exc:
        raise HiuError("key_incompatible", str(exc)) from exc


async def _record_rejection(
    db: AsyncSession,
    *,
    request: AbdmHiuHealthInformationRequest,
    care_context_reference: str | None,
    page_number: int,
    entry_index: int,
    media_type: str,
    declared_checksum: str | None,
    content_sha256: str,
    status: str,
    reason: str,
) -> None:
    """Keep a durable receipt for an authenticated transfer we refused."""
    db.add(
        AbdmReceivedBundle(
            facility_id=request.facility_id,
            hi_request_id=request.id,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256=content_sha256,
            status=status,
            failure_reason=reason,
        )
    )
    request.status = "partial"
    await db.flush()


async def receive_bundle(
    db: AsyncSession,
    *,
    request: AbdmHiuHealthInformationRequest,
    ciphertext_b64: str,
    hip_public_key_b64: str,
    hip_nonce_b64: str,
    care_context_reference: str | None,
    page_number: int = 0,
    entry_index: int = 0,
    media_type: str = "application/fhir+json",
    declared_checksum: str | None = None,
    now: datetime | None = None,
) -> AbdmReceivedBundle:
    """Authenticate, authorize and encrypt one external record at rest.

    Only a receipt leaves this function. Neither transport nor legacy callers
    can accidentally forward decrypted clinical content into a general queue.
    """
    now = now or datetime.now(UTC)

    if len(ciphertext_b64) > (records.MAX_DOCUMENT_BYTES + 16) * 4 // 3 + 4:
        raise HiuError("document_too_large", "The pushed document exceeds the size limit")

    if _aware(request.key_expires_at) <= now:
        request.status = "expired"
        _clear_key(request)
        raise HiuError("key_expired", "Key material for this request has expired")

    private_key = _load_private_key(request)
    aes_key, iv = hi_crypto.derive_shared_key(
        private_key=private_key,
        peer_public_key_b64=hip_public_key_b64,
        our_nonce_b64=request.nonce_b64,
        peer_nonce_b64=hip_nonce_b64,
    )

    try:
        plaintext = hi_crypto.decrypt(ciphertext_b64, aes_key=aes_key, iv=iv)
    except hi_crypto.HiCryptoError as exc:
        # Recorded, not swallowed. A bundle that failed to authenticate is a
        # security event: either the wrong key or a tampered payload. Treating
        # it as "no data" would let tampering read as an empty record.
        await _record_rejection(
            db,
            request=request,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256="",
            status="undecipherable",
            reason=str(exc),
        )
        raise HiuError("undecipherable", "A pushed bundle failed authentication") from exc

    digest_bytes = hashlib.sha256(plaintext.encode()).digest()
    digest_hex = digest_bytes.hex()
    # ABDM's data-flow specification makes entries[].checksum the MD5 of the
    # content before encryption; SHA-256 is still accepted from senders that
    # used it. Either is an integrity check only: AES-GCM authenticated it.
    md5_bytes = hashlib.md5(plaintext.encode(), usedforsecurity=False).digest()
    if declared_checksum and declared_checksum not in {
        digest_hex,
        base64.b64encode(digest_bytes).decode(),
        md5_bytes.hex(),
        base64.b64encode(md5_bytes).decode(),
    }:
        await _record_rejection(
            db,
            request=request,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256=digest_hex,
            status="rejected",
            reason="Declared checksum did not match decrypted content",
        )
        raise HiuError("checksum_mismatch", "A pushed bundle failed checksum verification")

    if media_type != "application/fhir+json":
        await _record_rejection(
            db,
            request=request,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256=digest_hex,
            status="rejected",
            reason="Unsupported media type",
        )
        raise HiuError("unsupported_media", "Only application/fhir+json is accepted")
    try:
        parsed = json.loads(plaintext)
    except (json.JSONDecodeError, RecursionError) as exc:
        await _record_rejection(
            db,
            request=request,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256=digest_hex,
            status="rejected",
            reason="Decrypted content was not valid JSON",
        )
        raise HiuError("invalid_fhir_json", "The decrypted bundle is not valid JSON") from exc
    if not isinstance(parsed, dict) or (
        parsed.get("resourceType") != "Bundle" or parsed.get("type") != "document"
    ):
        await _record_rejection(
            db,
            request=request,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256=digest_hex,
            status="rejected",
            reason="Decrypted content was not a FHIR document Bundle",
        )
        raise HiuError(
            "invalid_fhir_bundle", "The decrypted document is not a FHIR document Bundle"
        )

    try:
        grant = await records.grant_for(db, request, now=now)
        hi_type, document_at = records.validate_document(parsed, grant, care_context_reference)
    except records.RecordRefused as exc:
        await _record_rejection(
            db,
            request=request,
            care_context_reference=care_context_reference,
            page_number=page_number,
            entry_index=entry_index,
            media_type=media_type,
            declared_checksum=declared_checksum,
            content_sha256=digest_hex,
            status="rejected",
            reason=str(exc),
        )
        raise HiuError("document_not_authorised", str(exc)) from exc

    receipt = AbdmReceivedBundle(
        id=uuid.uuid4(),
        facility_id=request.facility_id,
        hi_request_id=request.id,
        care_context_reference=care_context_reference,
        page_number=page_number,
        entry_index=entry_index,
        media_type=media_type,
        declared_checksum=declared_checksum,
        content_sha256=digest_hex,
        status="stored",
        source_hip_id=grant.hip_id,
        hi_type=hi_type,
        document_at=document_at,
        wire_sha256=records.wire_digest(
            content=ciphertext_b64,
            public_key=hip_public_key_b64,
            nonce=hip_nonce_b64,
            reference=care_context_reference,
            media=media_type,
            checksum=declared_checksum,
        ),
        content_key_version=current_aes_key_version(),
    )
    receipt.content_encrypted = encrypt_pii(
        plaintext,
        key_version=receipt.content_key_version,
        associated_data=records.record_aad(receipt),
    )
    db.add(receipt)
    request.status = "partial"
    await db.flush()
    return receipt


async def complete_request(db: AsyncSession, *, request: AbdmHiuHealthInformationRequest) -> None:
    """Finish a transfer and drop the key that could still open it."""
    _clear_key(request)
    await db.flush()
