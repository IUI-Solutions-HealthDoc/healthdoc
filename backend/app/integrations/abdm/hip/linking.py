"""One link operation per explicit selection; token and link IDs never alias.

NHA accepts multiple HI-type groups in patient[]. Generating once per group
wastes its bounded token quota. Each selected context still names one document.
Legacy per-type operations retain their IDs/state on exact idempotent replays.

A link token belongs to the patient, not to one operation: HIP_INTI_LINK_504
has the HIP reuse a token that is still valid instead of generating another.
A link whose token_request_id is NULL reused one and never asked for its own.
"""

import json
import logging
import uuid
from collections import defaultdict
from datetime import UTC, datetime, timedelta

from cryptography.exceptions import InvalidTag
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.config import get_settings
from app.common.security import current_aes_key_version, decrypt_pii, encrypt_pii
from app.integrations.abdm.client import AbdmAuthError, safe_failure_summary
from app.integrations.abdm.facilities import FacilityNotServed, service_id_for
from app.integrations.abdm.hip import gateway
from app.integrations.abdm.hip.documents import DocumentUnavailable, resolve_context_document
from app.integrations.abdm.hip.models import AbdmCareContext, AbdmCareContextLink
from app.integrations.abdm.jobs import AbdmJob, enqueue, job_id, rearm
from app.patients.models import Patient

log = logging.getLogger("healthdoc.abdm.hip")

#: NHA issues a link token for six months. Stop a week short of the shortest
#: six months, so a token never lapses between this check and the request.
LINK_TOKEN_REUSE = timedelta(days=174)
#: NHA grants three link tokens per ABHA address in 24 hours (M2 v2.8), and a
#: fourth request can block the address for a day.
LINK_TOKENS_PER_DAY = 3
#: The slowest token callback seen took 16 minutes (30 Sep 2026). After this
#: long the callback is treated as lost and another request may ask instead.
TOKEN_CALLBACK_WAIT = timedelta(minutes=30)
#: The link token is invalid / does not belong to this ABHA address.
TOKEN_REFUSALS = frozenset({"ABDM-1026", "ABDM-1038"})


def token_aad(link: AbdmCareContextLink) -> bytes:
    return f"abdm:hip-link:{link.facility_id}:{link.id}:{link.abha_address}".encode()


def _patient_token_aad(patient: Patient) -> bytes:
    # Bound to the address: a chart that moves to another ABHA address must not
    # present the token issued for the previous one.
    return (
        f"abdm:patient-link-token:{patient.facility_id}:{patient.id}:{patient.abha_address}"
    ).encode()


def keep_patient_token(patient: Patient, token: str, *, received_at: datetime) -> None:
    # The date is sealed with the token, so neither can be changed on its own.
    patient.abha_linking_token_encrypted = encrypt_pii(
        json.dumps({"token": token, "received_at": received_at.isoformat()}),
        associated_data=_patient_token_aad(patient),
    )
    patient.abha_linking_key_version = current_aes_key_version()


def patient_token(patient: Patient, *, now: datetime) -> str | None:
    """The patient's link token while NHA still honours it, else None."""
    if patient.abha_linking_token_encrypted is None:
        return None
    try:
        kept = json.loads(
            decrypt_pii(
                patient.abha_linking_token_encrypted, associated_data=_patient_token_aad(patient)
            )
        )
        token, received_at = kept["token"], datetime.fromisoformat(kept["received_at"])
    except (InvalidTag, KeyError, TypeError, ValueError):
        # Another ABHA address's token, or one this deployment cannot read.
        return None
    return token if now < received_at + LINK_TOKEN_REUSE else None


def demographics(patient: Patient) -> dict[str, str]:
    if (
        patient.abha_linked_at is None
        or patient.deleted_at is not None
        or patient.merged_into_patient_id is not None
    ):
        raise DocumentUnavailable("A verified active patient ABHA binding is required")
    gender = {"male": "M", "female": "F", "other": "O"}.get(patient.sex)
    if not patient.abha_address or patient.dob is None or not gender or not patient.full_name:
        raise DocumentUnavailable(
            "ABHA address, date of birth, name and known gender are required for HIP linking"
        )
    return dict(
        abha_address=patient.abha_address,
        name=patient.full_name,
        gender=gender,
        year_of_birth=str(patient.dob.year),
    )


async def initiate(
    db: AsyncSession, *, patient: Patient, context_ids: list[uuid.UUID], idempotency_key: str
) -> list[AbdmCareContextLink]:
    demographics(patient)
    if not context_ids or len(context_ids) != len(set(context_ids)):
        raise DocumentUnavailable("Select distinct finalized documents to link")
    contexts = (
        (
            await db.execute(
                select(AbdmCareContext).where(
                    AbdmCareContext.id.in_(context_ids),
                    AbdmCareContext.facility_id == patient.facility_id,
                    AbdmCareContext.patient_id == patient.id,
                )
            )
        )
        .scalars()
        .all()
    )
    if len(contexts) != len(context_ids):
        raise DocumentUnavailable("One or more selected documents are unavailable")
    for context in contexts:
        await resolve_context_document(db, context)
    references = sorted(context.reference for context in contexts)
    prefix = f"healthdoc:hip-link:{patient.facility_id}:{patient.id}:{idempotency_key}"
    ident = uuid.uuid5(uuid.NAMESPACE_URL, f"{prefix}:document-batch")
    # Search ALL old type IDs, not only newly selected types. Otherwise a
    # changed selection could silently reuse an old key for a different ask.
    legacy_ids = [
        uuid.uuid5(uuid.NAMESPACE_URL, f"{prefix}:{hi_type}") for hi_type in gateway.HI_TYPES
    ]
    existing = list(
        (
            await db.execute(
                select(AbdmCareContextLink)
                .where(
                    AbdmCareContextLink.id.in_([ident, *legacy_ids]),
                    AbdmCareContextLink.facility_id == patient.facility_id,
                    AbdmCareContextLink.patient_id == patient.id,
                )
                .order_by(AbdmCareContextLink.id)
            )
        ).scalars()
    )
    if existing:
        held = sorted(ref for link in existing for ref in link.care_context_references)
        if (
            held != references
            or any(link.abha_address != patient.abha_address for link in existing)
            or (len(existing) > 1 and any(link.id == ident for link in existing))
        ):
            raise DocumentUnavailable("Idempotency key was already used for different documents")
        return existing  # Never reset old attempts or enqueue a replacement generation.

    # Checked before the token job exists: NHA grants three link tokens per
    # ABHA address a day, and a token spent on an unsendable label is lost.
    try:
        for label in (patient.full_name, *(context.display for context in contexts)):
            gateway.wire_display(label)
    except ValueError:
        raise DocumentUnavailable(
            "The patient name or a document label has no characters ABDM accepts"
        ) from None

    link = AbdmCareContextLink(
        id=ident,
        facility_id=patient.facility_id,
        patient_id=patient.id,
        abha_address=patient.abha_address,
        care_context_references=references,
        status="pending",
        token_request_id=str(job_id("link_token", ident)),
        gateway_request_id=str(job_id("link_context", ident)),
    )
    db.add(link)
    await db.flush()
    await enqueue(db, kind="link_token", target_id=link.id, facility_id=link.facility_id)
    return [link]


async def link_automatically(db: AsyncSession, *, patient: Patient, context: AbdmCareContext) -> None:
    """Queue the link for a record that has just been saved.

    HIP_INTI_LINK_505: "Linking of health records should be done automatically
    once records have been saved at HIP end." This runs in the transaction that
    saves the record and sends nothing itself. A record that cannot be linked
    must still be saved, so it stays in the doctor's list as not linked.
    """
    if not get_settings().abdm_auto_link or patient.abha_linked_at is None:
        return
    try:
        # A hospital outside ABDM must not collect links nothing will ever send.
        await service_id_for(db, patient.facility_id, "hip")
        await initiate(
            db,
            patient=patient,
            context_ids=[context.id],
            idempotency_key=f"auto:{context.reference}",
        )
    except (DocumentUnavailable, FacilityNotServed) as exc:
        log.info("A saved record was not linked automatically: %s", exc)


async def token_requests(
    db: AsyncSession, *, facility_id: uuid.UUID, abha_address: str, since: datetime,
    exclude: uuid.UUID,
) -> list[tuple[AbdmCareContextLink, AbdmJob]]:
    """Token requests that reached, or may have reached, NHA for this address."""
    rows = await db.execute(
        select(AbdmCareContextLink, AbdmJob)
        .join(AbdmJob, AbdmJob.target_id == AbdmCareContextLink.id)
        .where(
            AbdmJob.kind == "link_token",
            AbdmJob.facility_id == facility_id,
            AbdmJob.id != exclude,
            # Queued work has sent nothing; a reused token was never requested.
            AbdmJob.status.in_(["leased", "done", "dead"]),
            AbdmCareContextLink.token_request_id.is_not(None),
            AbdmCareContextLink.facility_id == facility_id,
            AbdmCareContextLink.abha_address == abha_address,
            AbdmJob.updated_at >= since,
        )
    )
    return [(link, job) for link, job in rows.all()]


async def token_wait(
    db: AsyncSession, link: AbdmCareContextLink, *, request: uuid.UUID, now: datetime
) -> str | None:
    """Why this link must not ask NHA for a token yet, or None if it may.

    One consultation saves several documents. The first asks for the token and
    the others wait for it instead of spending the day's three between them.
    """
    recent = await token_requests(
        db, facility_id=link.facility_id, abha_address=link.abha_address,
        since=now - timedelta(hours=24), exclude=request,
    )
    for other, job in recent:
        sent_at = job.updated_at if job.updated_at.tzinfo else job.updated_at.replace(tzinfo=UTC)
        if (
            other.status == "pending"
            and other.link_token_encrypted is None
            and (
                job.status == "leased"
                or (job.status == "done" and sent_at > now - TOKEN_CALLBACK_WAIT)
            )
        ):
            return "Waiting for this patient's link token"
    if len(recent) >= LINK_TOKENS_PER_DAY:
        return "Daily link token limit reached for this ABHA address"
    return None


async def reuse_token(
    db: AsyncSession, link: AbdmCareContextLink, patient: Patient, *, never_asked: bool
) -> bool:
    """Send this link with the token the patient already has, if it is valid."""
    now = datetime.now(UTC)
    token = patient_token(patient, now=now)
    if token is None:
        return False
    if never_asked:
        link.token_request_id = None
    _give_token(link, token, now=now)
    await _queue_link(db, link)
    await db.commit()
    return True


async def can_still_send(db: AsyncSession, link: AbdmCareContextLink, *, now: datetime) -> bool:
    """A queued link may outlive its own copy's window while the patient's token is valid."""
    job = await db.get(AbdmJob, job_id("link_context", link.id))
    patient = await db.get(Patient, link.patient_id)
    return (
        job is not None
        and job.status in {"pending", "leased"}
        and patient is not None
        and patient_token(patient, now=now) is not None
    )


def _give_token(link: AbdmCareContextLink, token: str, *, now: datetime) -> None:
    link.link_token_encrypted = encrypt_pii(token, associated_data=token_aad(link))
    # Cap on this operation's own copy, not NHA's validity. The copy that is
    # reused is the patient's; its age comes from when we received it, never
    # from an unverified JWT payload.
    link.token_use_until = now + timedelta(minutes=5)


async def _queue_link(db: AsyncSession, link: AbdmCareContextLink) -> None:
    job = await db.get(AbdmJob, job_id("link_context", link.id), populate_existing=True)
    # Dead here means the previous token was refused and this one replaces it.
    queue = rearm if job is not None and job.status == "dead" else enqueue
    await queue(db, kind="link_context", target_id=link.id, facility_id=link.facility_id)


def refuses_token(exc: Exception) -> bool:
    """Did the gateway refuse the link token, rather than our session or the request?"""
    if isinstance(exc, AbdmAuthError) and exc.stage != "session" and exc.status_code == 401:
        return True
    return not TOKEN_REFUSALS.isdisjoint(safe_failure_summary(exc).split(":"))


async def replace_refused_token(db: AsyncSession, link: AbdmCareContextLink) -> bool:
    """Forget a refused token; ask for a new one if this link had reused it.

    True means the link goes on with a new token. A link that asked for its own
    token gets no second one: a new token refused as well is a real failure.
    """
    patient = await db.get(
        Patient, link.patient_id, with_for_update=True, populate_existing=True
    )
    refused = (
        decrypt_pii(link.link_token_encrypted, associated_data=token_aad(link))
        if link.link_token_encrypted is not None
        else None
    )
    # Another link may have replaced the token while this refusal was on its way.
    if patient is not None and (
        refused is None or patient_token(patient, now=datetime.now(UTC)) in (None, refused)
    ):
        patient.abha_linking_token_encrypted = None
        patient.abha_linking_key_version = None
    link.link_token_encrypted = None
    link.token_use_until = None
    if patient is None or link.token_request_id is not None:
        return False
    link.token_request_id = str(job_id("link_token", link.id))
    # NHA may answer a repeated REQUEST-ID with the refusal it already gave.
    link.gateway_request_id = str(uuid.uuid5(uuid.UUID(link.gateway_request_id), "new-token"))
    await rearm(db, kind="link_token", target_id=link.id, facility_id=link.facility_id)
    return True


async def accept_token(
    db: AsyncSession, link: AbdmCareContextLink, token: str, abha_address: str | None
) -> None:
    if abha_address is not None and abha_address != link.abha_address:
        raise DocumentUnavailable("Token identity does not match this link operation")
    if link.status != "pending" or link.link_token_encrypted is not None:
        return
    if not token or len(token) > 16384:
        raise DocumentUnavailable("Link token is missing or too large")
    now = datetime.now(UTC)
    _give_token(link, token, now=now)
    patient = await db.get(
        Patient, link.patient_id, with_for_update=True, populate_existing=True
    )
    if patient is not None and patient.abha_address == link.abha_address:
        keep_patient_token(patient, token, received_at=now)
    await _queue_link(db, link)


async def send_link(db: AsyncSession, link: AbdmCareContextLink) -> None:
    if link.status != "pending":
        return
    patient = await db.get(Patient, link.patient_id)
    if patient is None or patient.abha_address != link.abha_address:
        raise DocumentUnavailable("Patient identity changed during linking")
    now, deadline = datetime.now(UTC), link.token_use_until
    if deadline is not None and deadline.tzinfo is None:
        deadline = deadline.replace(tzinfo=UTC)
    if link.link_token_encrypted is not None and deadline is not None and deadline > now:
        token = decrypt_pii(link.link_token_encrypted, associated_data=token_aad(link))
    else:
        token = patient_token(patient, now=now)
    if token is None:
        link.status, link.failure_reason = (
            "expired",
            "Link credential use window expired; start linking again",
        )
        link.link_token_encrypted = None
        await db.commit()
        return
    contexts = (
        (
            await db.execute(
                select(AbdmCareContext).where(
                    AbdmCareContext.patient_id == link.patient_id,
                    AbdmCareContext.facility_id == link.facility_id,
                    AbdmCareContext.reference.in_(link.care_context_references),
                )
            )
        )
        .scalars()
        .all()
    )
    if not contexts or len(contexts) != len(link.care_context_references):
        raise DocumentUnavailable("Link operation must identify the complete document selection")
    groups = defaultdict(list)
    for context in contexts:
        await resolve_context_document(db, context)
        groups[context.hi_type].append(
            {"referenceNumber": context.reference, "display": context.display}
        )
    groups = {
        kind: sorted(items, key=lambda item: item["referenceNumber"])
        for kind, items in groups.items()
    }
    selection = (
        {"hi_type": contexts[0].hi_type, "care_contexts": groups[contexts[0].hi_type]}
        if len(groups) == 1
        else {"groups": groups}
    )
    await gateway.link_care_contexts(
        service_id=await service_id_for(db, link.facility_id, "hip"),
        abha_address=link.abha_address,
        link_token=token,
        display=patient.full_name,
        **selection,
        request_id=link.gateway_request_id,
    )


#: Job summaries that record a synchronous gateway refusal of the link request.
_REFUSAL_PREFIXES = ("AbdmRejected:", "AbdmAuthError:")


async def release_refused_link(
    db: AsyncSession, *, link_id: uuid.UUID, reason: str, token_refused: bool = False
) -> bool:
    """Close a link whose token or link request the gateway refused outright.

    NHA sends no callback for a refused request, so a pending link would lock
    its documents in the doctor's picker for good (29 Sep 2026). Only definitive
    refusals (4xx, 401/403) come here. An ambiguous response keeps the link
    pending, because the gateway may still act on it and call back.
    """
    link = (
        await db.execute(
            select(AbdmCareContextLink)
            .where(AbdmCareContextLink.id == link_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if link is None or link.status != "pending":
        return False
    if token_refused and await replace_refused_token(db, link):
        await db.commit()
        return False
    link.status = "failed"
    link.failure_reason = f"Gateway refused the link request ({reason[:100]})"
    link.link_token_encrypted = None
    link.token_use_until = None
    await db.commit()
    return True


async def release_links_refused_before(db: AsyncSession, *, facility_id: uuid.UUID) -> int:
    """Reconcile links left pending by a refusal recorded before the release existed."""
    rows = (
        await db.execute(
            select(AbdmCareContextLink.id, AbdmJob.last_error)
            .join(AbdmJob, AbdmJob.target_id == AbdmCareContextLink.id)
            .where(
                AbdmCareContextLink.facility_id == facility_id,
                AbdmCareContextLink.status == "pending",
                AbdmJob.kind == "link_context",
                AbdmJob.status == "dead",
            )
        )
    ).all()
    released = 0
    for link_id, error in rows:
        if (error or "").startswith(_REFUSAL_PREFIXES):
            released += await release_refused_link(db, link_id=link_id, reason=error)
    return released
