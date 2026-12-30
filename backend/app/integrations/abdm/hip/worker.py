"""HIP health-information bundle assembly and direct delivery to an HIU.

ABDM brokers the request but does not carry the clinical payload. For each
consented care context this worker builds an NRCeS FHIR document, encrypts it
to the HIU's ephemeral public key, and POSTs one independently encrypted page
to the nominated data-push URL. One context per page avoids AES-GCM nonce/key
reuse while still following ABDM's page contract.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import socket
import uuid
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Discharge
from app.allergies.models import Allergy
from app.billing.models import Invoice, InvoiceItem
from app.common.config import get_settings
from app.common.db import SessionLocal
from app.files import service as files_service
from app.files.models import FileRecord
from app.immunization.models import ImmunizationRecord, VaccineCatalogue
from app.integrations.abdm.client import safe_rejection_message
from app.integrations.abdm.facilities import service_id_for
from app.integrations.abdm.fhir.builder import (
    DOCUMENT_CONTENT_TYPES,
    MAX_DOCUMENT_ATTACHMENT_BYTES,
    build_clinical_bundle,
)
from app.integrations.abdm.hip import gateway as hip_gateway
from app.integrations.abdm.hip import service as hip_service
from app.integrations.abdm.hip.documents import (
    DocumentSource,
    DocumentUnavailable,
    resolve_context_document,
)
from app.integrations.abdm.hip.models import (
    AbdmCareContext,
    AbdmHipConsentArtefact,
    AbdmHipHealthInformationRequest,
    AbdmHipTransferPage,
    AbdmReleasedDocument,
)
from app.integrations.abdm.jobs import AbdmJob, enqueue, job_id
from app.nursing.models import Vitals
from app.opd.models import Diagnosis
from app.orders.models import Order, Prescription, PrescriptionItem
from app.pathology.models import LabOrderItem, LabResult
from app.patients.models import Patient
from app.radiology.models import RadiologyOrderItem, RadiologyReport
from app.users.models import Facility, User

log = logging.getLogger("healthdoc.abdm.hip.transfer")

_FHIR_MEDIA = "application/fhir+json"
_MAX_ATTEMPTS = 3


class TransferError(RuntimeError):
    """A safe operational reason why a transfer could not be completed."""


class TransientTransferError(TransferError):
    """A transport outage; retry the frozen page, not a newly built document."""


class PageRefused(TransferError):
    """The HIU refused this one document for good (a 4xx other than 404, 408,
    425 or 429). It is reported ERRORED and the remaining pages still go:
    live 7 Oct 2026, one refused X-ray report held back six other records."""


class HiuTransactionUnknown(TransientTransferError):
    """The HIU answered 404: it does not know this transaction yet.

    NHA delivers the HIU's on-request, which carries the transaction id, on
    its own schedule; our push reached the HIU first (live, 3 Oct 2026). This
    is waiting, not failing, and lasts at most until the HIU's key expires.
    """


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


async def _validate_data_push_url(raw: str) -> str:
    """Reject clear-text and internal destinations before making an HTTP call."""
    parsed = urlparse(raw)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise TransferError("HIU dataPushUrl must be an HTTPS URL without user information")
    if parsed.fragment:
        raise TransferError("HIU dataPushUrl must not contain a fragment")
    host = parsed.hostname.rstrip(".").lower()
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local"):
        raise TransferError("HIU dataPushUrl resolves to a local host")
    try:
        addresses = [ipaddress.ip_address(host)]
    except ValueError:
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(
                host,
                parsed.port or 443,
                type=socket.SOCK_STREAM,
            )
        except OSError as exc:
            raise TransferError("HIU dataPushUrl hostname could not be resolved") from exc
        addresses = list({ipaddress.ip_address(info[4][0]) for info in infos})
    if not addresses or any(not address.is_global for address in addresses):
        raise TransferError("HIU dataPushUrl must resolve only to public addresses")
    return raw


def _result_observations(test_name: str, result_data: dict[str, Any], result_id: Any) -> list[dict]:
    observations: list[dict] = []
    for position, (name, raw) in enumerate(sorted(result_data.items())):
        if raw is None:
            continue
        value, unit = raw, None
        if isinstance(raw, dict) and "value" in raw:
            value = raw.get("value")
            unit = raw.get("unit")
        elif isinstance(raw, dict | list):
            value = json.dumps(raw, sort_keys=True, separators=(",", ":"))
        if value is None:
            continue
        observations.append(
            {
                "id": f"{result_id}:{position}",
                "name": f"{test_name} — {name}",
                "value": value,
                "unit": unit,
            }
        )
    return observations


#: HealthDoc's visit types onto ndhm-invoice-types; anything else is "Others".
_INVOICE_TYPE_BY_VISIT = {"opd": "03", "teleconsult": "03", "emergency": "03", "ipd": "02"}


async def _invoice_facts(
    db: AsyncSession,
    context: AbdmCareContext,
    source: DocumentSource,
    *,
    patient: Patient,
    facility: Facility,
) -> dict[str, Any]:
    """An issued bill: its lines and totals, authored by the facility."""
    invoice = await db.get(Invoice, source.source_id, populate_existing=True)
    if invoice is None:
        raise TransferError("Invoice is unavailable")
    if not facility.hfr_facility_id:
        raise TransferError("Facility has no HFR identifier")
    lines = list(
        (
            await db.execute(
                select(InvoiceItem)
                .where(InvoiceItem.invoice_id == invoice.id)
                .order_by(InvoiceItem.created_at, InvoiceItem.id)
            )
        )
        .scalars()
        .all()
    )
    if not lines:
        raise TransferError("Invoice has no charge lines")
    visit_type = str(getattr(source.visit, "visit_type", "") or "").lower()
    return {
        "patient": {
            "id": patient.id,
            "name": patient.full_name,
            "identifier": patient.uhid or patient.thid,
            "abha_number": patient.abha_number,
            "gender": patient.sex,
            "birth_date": patient.dob,
            "mobile": patient.mobile,
        },
        "practitioner": None,
        "organization": {"id": facility.id, "name": facility.name, "hfr_id": facility.hfr_facility_id},
        "encounter": None,
        "authored_at": source.authored_at,
        "care_context_reference": context.reference,
        "document_label": context.display,
        "invoice": {
            "id": invoice.id,
            "number": invoice.invoice_number,
            "status": invoice.status,
            "type_code": _INVOICE_TYPE_BY_VISIT.get(visit_type, "99"),
            "issued_at": source.authored_at,
            "discount_amount": invoice.discount_amount,
            "scheme_adjustment": invoice.scheme_adjustment,
            "net_amount": invoice.net_amount,
            "lines": [
                {
                    "id": line.id,
                    "category": line.charge_category,
                    "description": line.description,
                    "quantity": line.quantity,
                    "amount": line.amount,
                }
                for line in lines
            ],
        },
    }


async def _document_facts(
    db: AsyncSession,
    context: AbdmCareContext,
    source: DocumentSource,
    *,
    patient: Patient,
    facility: Facility,
) -> dict[str, Any]:
    """A released PDF: its exact uploaded bytes, authored by the facility."""
    released = await db.get(AbdmReleasedDocument, source.source_id, populate_existing=True)
    file = await db.get(FileRecord, released.file_id, populate_existing=True) if released else None
    if released is None or file is None:
        raise TransferError("Released document is unavailable")
    if not facility.hfr_facility_id:
        raise TransferError("Facility has no HFR identifier")
    if file.content_type not in DOCUMENT_CONTENT_TYPES:
        raise TransferError("Released document is not a PDF")
    try:
        content = await files_service.read_file_bytes(
            file, max_bytes=MAX_DOCUMENT_ATTACHMENT_BYTES
        )
    except files_service.FileContentUnavailable as exc:
        raise TransferError(str(exc)) from exc
    return {
        "patient": {
            "id": patient.id,
            "name": patient.full_name,
            "identifier": patient.uhid or patient.thid,
            "abha_number": patient.abha_number,
            "gender": patient.sex,
            "birth_date": patient.dob,
            "mobile": patient.mobile,
        },
        "practitioner": None,
        "organization": {"id": facility.id, "name": facility.name, "hfr_id": facility.hfr_facility_id},
        "encounter": None,
        "authored_at": source.authored_at,
        "care_context_reference": context.reference,
        "document_label": context.display,
        "document": {
            "id": released.id,
            "title": released.title,
            "content_type": file.content_type,
            "content": content,
            "document_date": released.document_date,
        },
    }


async def _clinical_facts(
    db: AsyncSession,
    context: AbdmCareContext,
    *,
    facility: Facility,
) -> dict[str, Any]:
    """Read the exact rows that substantiate one care-context document."""
    patient = await db.get(Patient, context.patient_id)
    if patient is None or context.facility_id != facility.id:
        raise TransferError("Care context is not attached to this facility's patient")
    try:
        source = await resolve_context_document(db, context)
    except DocumentUnavailable as exc:
        raise TransferError(str(exc)) from exc
    visit, primary = source.visit, source.encounter
    encounters = [primary] if primary is not None else []
    if source.kind == "invoice":
        return await _invoice_facts(db, context, source, patient=patient, facility=facility)
    if source.kind == "document":
        return await _document_facts(db, context, source, patient=patient, facility=facility)
    practitioner = await db.get(User, source.author_id)
    if practitioner is None:
        raise TransferError("Document author has no registration number")
    practitioner_facts: dict[str, Any] | None = {"id": practitioner.id, "name": practitioner.full_name}
    if (practitioner.registration_number or "").strip():
        practitioner_facts["registration_number"] = practitioner.registration_number
    elif source.kind == "lab-result":
        # A laboratory result is entered and verified by laboratory staff, who
        # hold no medical registration. The report is the laboratory's, so the
        # facility authors it; nobody is given a licence they do not hold.
        # Live 6 Oct 2026, every lab report failed transfer here.
        practitioner_facts = None
    else:
        settings = get_settings()
        # Never turn a missing licence into a plausible licence. This opt-in
        # is exact-document scoped, development only, and emits AN in a local
        # sandbox namespace. The normal production requirement is unchanged.
        sandbox_author_allowed = (
            settings.environment == "dev"
            and settings.abdm_gateway_base_url == "https://dev.abdm.gov.in"
            and settings.abdm_x_cm_id == "sbx"
            and context.id in settings.abdm_sandbox_local_author_context_ids
            and source.kind == "wellness"
            and context.display.startswith("ABDM SANDBOX TEST — SYNTHETIC WellnessRecord;")
            and practitioner.username.startswith("dev.")
            and practitioner.is_active
            and practitioner.facility_id == facility.id
        )
        if not sandbox_author_allowed:
            raise TransferError("Document author has no registration number")
        practitioner_facts["sandbox_account_id"] = str(practitioner.id)
    if not facility.hfr_facility_id:
        raise TransferError("Facility has no HFR identifier")
    patient_facts = {
        "id": patient.id,
        "name": patient.full_name,
        "identifier": patient.uhid or patient.thid,
        "abha_number": patient.abha_number,
        "gender": patient.sex,
        "birth_date": patient.dob,
        "mobile": patient.mobile,
    }
    organization_facts = {
        "id": facility.id,
        "name": facility.name,
        "hfr_id": facility.hfr_facility_id,
    }
    if source.kind == "immunization":
        record = await db.get(ImmunizationRecord, source.source_id, populate_existing=True)
        vaccine = await db.get(VaccineCatalogue, record.vaccine_id) if record else None
        if record is None or vaccine is None:
            raise TransferError("Immunization record is unavailable")
        return {
            "patient": patient_facts,
            "practitioner": practitioner_facts,
            "organization": organization_facts,
            "encounter": None,
            "authored_at": source.authored_at,
            "care_context_reference": context.reference,
            "document_label": context.display,
            "immunizations": [
                {
                    "id": record.id,
                    "vaccine": vaccine.name,
                    "target_disease": vaccine.target_disease,
                    "occurred_at": record.administered_at,
                    "dose_number": record.dose_number,
                    "lot_number": record.batch_number,
                    "expiration_date": record.expiry_date,
                    "manufacturer": record.manufacturer,
                    "site": record.site,
                    "route": record.route,
                    "adverse_reaction": record.adverse_reaction,
                    "notes": record.notes,
                }
            ],
        }

    # Only the selected consultation/wellness record owns encounter-wide facts.
    # A prescription or report must not absorb its siblings from the same visit.
    encounter_ids = (
        [row.id for row in encounters] if source.kind in {"encounter", "wellness"} else []
    )
    diagnoses = list(
        (await db.execute(select(Diagnosis).where(Diagnosis.encounter_id.in_(encounter_ids))))
        .scalars()
        .all()
    )
    allergies = (
        list(
            (
                await db.execute(
                    select(Allergy).where(
                        Allergy.patient_id == patient.id,
                        Allergy.status == "active",
                        Allergy.created_at <= source.authored_at,
                    )
                )
            )
            .scalars()
            .all()
        )
        if source.kind == "encounter"
        else []
    )
    vitals = list(
        (
            await db.execute(
                select(Vitals)
                .where(
                    Vitals.patient_id == patient.id,
                    Vitals.encounter_id.in_(encounter_ids),
                    Vitals.measured_at <= source.authored_at,
                )
                .order_by(Vitals.measured_at.asc())
            )
        )
        .scalars()
        .all()
    )

    prescriptions = (
        list(
            (await db.execute(select(Prescription).where(Prescription.id == source.source_id)))
            .scalars()
            .all()
        )
        if source.kind == "prescription"
        else []
    )
    prescription_ids = [row.id for row in prescriptions]
    prescription_items = (
        list(
            (
                await db.execute(
                    select(PrescriptionItem).where(
                        PrescriptionItem.prescription_id.in_(prescription_ids)
                    )
                )
            )
            .scalars()
            .all()
        )
        if prescription_ids
        else []
    )

    lab_rows = (
        list(
            (
                await db.execute(
                    select(LabOrderItem, LabResult)
                    .join(Order, Order.id == LabOrderItem.order_id)
                    .join(LabResult, LabResult.lab_order_item_id == LabOrderItem.id)
                    .where(
                        LabResult.id == source.source_id,
                        LabResult.is_current.is_(True),
                        LabResult.status.in_(("final", "corrected")),
                    )
                )
            ).all()
        )
        if source.kind == "lab-result"
        else []
    )
    radiology_rows = (
        list(
            (
                await db.execute(
                    select(RadiologyOrderItem, RadiologyReport)
                    .join(Order, Order.id == RadiologyOrderItem.order_id)
                    .join(
                        RadiologyReport,
                        RadiologyReport.radiology_order_item_id == RadiologyOrderItem.id,
                    )
                    .where(
                        RadiologyReport.id == source.source_id,
                        RadiologyReport.is_current.is_(True),
                        RadiologyReport.status.in_(("final", "corrected")),
                    )
                )
            ).all()
        )
        if source.kind == "radiology-report"
        else []
    )

    discharge_row = (
        (
            await db.execute(
                select(Admission, Discharge)
                .join(Discharge, Discharge.admission_id == Admission.id)
                .where(Discharge.id == source.source_id)
            )
        ).first()
        if source.kind == "discharge"
        else None
    )

    observation_names = (
        ("height_cm", "Height", "cm"),
        ("weight_kg", "Weight", "kg"),
        ("bmi", "Body mass index", "kg/m2"),
        ("temp_c", "Body temperature", "Cel"),
        ("pulse_bpm", "Pulse rate", "/min"),
        ("resp_rate", "Respiratory rate", "/min"),
        ("bp_systolic", "Systolic blood pressure", "mm[Hg]"),
        ("bp_diastolic", "Diastolic blood pressure", "mm[Hg]"),
        ("spo2_pct", "Peripheral oxygen saturation", "%"),
        ("pain_score", "Pain score", "score"),
    )
    observations = [
        {
            "id": f"{row.id}:{attribute}",
            "name": display,
            "value": getattr(row, attribute),
            "unit": unit,
            "effective": row.measured_at,
        }
        for row in vitals
        for attribute, display, unit in observation_names
        if getattr(row, attribute) is not None
    ]
    medications = [
        {
            "id": item.id,
            "name": item.medicine_name,
            "dosage": item.dosage,
            "frequency": item.frequency,
            "route": item.route,
            "instructions": item.instructions,
            "status": item.status,
        }
        for item in prescription_items
    ]
    reports = [
        {
            "id": result.id,
            "kind": "lab",
            "test_code": item.test_code,
            "name": item.test_name,
            "issued": source.authored_at,
            "conclusion": result.remarks,
            "observations": _result_observations(
                item.test_name, result.result_data or {}, result.id
            ),
        }
        for item, result in lab_rows
    ]
    reports.extend(
        {
            "id": report.id,
            "kind": "radiology",
            "modality": item.modality,
            "pacs_study_uid": item.pacs_study_uid,
            "name": item.scan_type,
            "issued": report.created_at,
            "conclusion": "\n\n".join(
                value for value in (report.findings, report.impression) if value
            ),
            "observations": [],
        }
        for item, report in radiology_rows
    )

    note_parts = []
    for label, value in (
        ("Subjective", primary.subjective if primary else None),
        ("Objective", primary.objective if primary else None),
        ("Assessment", primary.assessment if primary else None),
        ("Plan", primary.plan if primary else None),
    ):
        if value:
            note_parts.append(f"{label}: {value}")
    authored_at = source.authored_at
    encounter_status = "discharged" if discharge_row else visit.status
    encounter_class = "IMP" if discharge_row else "AMB"

    common = {
        "patient": patient_facts,
        "practitioner": practitioner_facts,
        "organization": organization_facts,
        "encounter": {
            "id": primary.id if primary else visit.id,
            "status": encounter_status,
            "class": encounter_class,
            "patient_name": patient.full_name,
            "start": primary.started_at if primary else discharge_row[0].admitted_at,
            "end": discharge_row[1].discharged_at if discharge_row else primary.ended_at,
        },
        "authored_at": authored_at,
        "care_context_reference": context.reference,
        "document_label": context.display,
        "chief_complaints": [
            {"id": row.id, "text": row.chief_complaint} for row in encounters if row.chief_complaint
        ],
        "diagnoses": [
            {
                "id": row.id,
                "text": row.diagnosis_text,
                "code": row.icd_code,
                "system": "http://hl7.org/fhir/sid/icd-10",
            }
            for row in diagnoses
        ],
        "allergies": [
            {
                "id": row.id,
                "substance": row.substance_text,
                "reaction": row.reaction,
                "status": row.status,
            }
            for row in allergies
        ],
        "observations": observations,
        "medications": medications,
        "diagnostic_reports": reports,
    }

    if context.hi_type == "OPConsultation":
        common["care_plan"] = "\n".join(note_parts) or None
    elif context.hi_type == "Prescription":
        common.update(
            chief_complaints=[],
            diagnoses=[],
            allergies=[],
            observations=[],
            diagnostic_reports=[],
            care_plan=None,
        )
    elif context.hi_type == "DiagnosticReport":
        common.update(
            chief_complaints=[],
            diagnoses=[],
            allergies=[],
            observations=[],
            medications=[],
            care_plan=None,
        )
    elif context.hi_type == "DischargeSummary":
        if discharge_row is None or not discharge_row[1].discharge_summary:
            raise TransferError("Discharge context has no finalized discharge summary")
        common["care_plan"] = discharge_row[1].discharge_summary
    elif context.hi_type == "WellnessRecord":
        common.update(
            chief_complaints=[],
            diagnoses=[],
            allergies=[],
            medications=[],
            diagnostic_reports=[],
            care_plan=None,
        )
    else:
        raise TransferError(f"No clinical mapper exists for HI type {context.hi_type}")
    return common


def _hiu_key_material(row: AbdmHipHealthInformationRequest) -> tuple[str, str, str]:
    material = row.hiu_key_material or {}
    public = material.get("dhPublicKey") or {}
    key_value, nonce, expiry = public.get("keyValue"), material.get("nonce"), public.get("expiry")
    if not all(isinstance(value, str) and value for value in (key_value, nonce, expiry)):
        raise TransferError("HIU key material is incomplete")
    try:
        expiry_at = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
    except ValueError as exc:
        raise TransferError("HIU key expiry is invalid") from exc
    if _aware(expiry_at) <= datetime.now(UTC):
        raise TransferError("HIU key material has expired")
    return key_value, nonce, expiry


async def _post_page(url: str, payload: dict[str, Any]) -> None:
    last_error: Exception | None = None
    last_status: int | None = None
    async with httpx.AsyncClient(timeout=30.0, follow_redirects=False) as client:
        for attempt in range(_MAX_ATTEMPTS):
            try:
                response = await client.post(url, json=payload)
                if 200 <= response.status_code < 300:
                    return
                last_status = response.status_code
                last_error = TransferError(_push_refusal(response))
            except httpx.HTTPError as exc:
                last_status = None
                last_error = exc
            if attempt + 1 < _MAX_ATTEMPTS:
                await asyncio.sleep(0.25 * (2**attempt))
    reason = str(last_error) if isinstance(last_error, TransferError) else type(last_error).__name__
    if last_status == 404:
        raise HiuTransactionUnknown(f"HIU data push failed ({reason})") from last_error
    if last_status is not None and 400 <= last_status < 500 and last_status not in {408, 425, 429}:
        raise PageRefused(f"HIU refused the document ({reason})") from last_error
    raise TransientTransferError(f"HIU data push failed ({reason})") from last_error


def _push_refusal(response: httpx.Response) -> str:
    """Status and ABDM code of a refused push; its message goes to the log only.

    The worker used to keep only "failed after bounded retries", and the
    reason ABDM's PHR refused a page (our key encoding, 1 October 2026) had to
    be recovered by replaying the page by hand.
    """
    try:
        body = response.json()
    except ValueError:
        body = None
    error = body.get("error", body) if isinstance(body, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    code = str(code).strip().rstrip(":").strip()[:20] if code else ""
    message = safe_rejection_message(body) if body is not None else None
    if message:
        log.warning("HIU refused a data push: HTTP %s %s %s", response.status_code, code, message)
    return f"HIU returned HTTP {response.status_code}" + (f" {code}" if code else "")


async def _notify_gateway(
    row: AbdmHipHealthInformationRequest,
    *,
    service_id: str,
    session_status: str,
    statuses: list[dict[str, str]],
) -> None:
    last_error: Exception | None = None
    for attempt in range(_MAX_ATTEMPTS):
        try:
            await hip_gateway.notify_hi_transfer(
                service_id=service_id,
                consent_id=row.consent_artefact_id,
                transaction_id=row.transaction_id,
                session_status=session_status,
                status_responses=statuses,
                request_id=str(job_id("hip_notify", row.id)),
            )
            return
        except Exception as exc:  # outbound client normalises gateway errors
            last_error = exc
            if attempt + 1 < _MAX_ATTEMPTS:
                await asyncio.sleep(0.25 * (2**attempt))
    raise TransferError("ABDM transfer notification failed after bounded retries") from last_error


async def transfer_transaction(transaction_id: str, *, retry_transport: bool = False) -> None:
    """Complete one previously acknowledged HIP transfer transaction."""
    statuses: list[dict[str, str]] = []
    async with SessionLocal() as db:
        row = (
            await db.execute(
                select(AbdmHipHealthInformationRequest).where(
                    AbdmHipHealthInformationRequest.transaction_id == transaction_id
                )
            )
        ).scalar_one_or_none()
        if row is None:
            log.error("ABDM transfer row disappeared before worker start")
            return
        if row.status == "delivered":
            return
        try:
            if row.requested_from is None or row.requested_to is None or not row.requested_hi_types:
                raise TransferError("Original transfer scope is unavailable; request data again")
            push_url = await _validate_data_push_url(row.data_push_url)
            artefact = (
                await db.execute(
                    select(AbdmHipConsentArtefact).where(
                        AbdmHipConsentArtefact.facility_id == row.facility_id,
                        AbdmHipConsentArtefact.consent_artefact_id == row.consent_artefact_id,
                    )
                )
            ).scalar_one_or_none()
            if artefact is None:
                raise TransferError("Consent artefact disappeared before transfer")
            authorisation = await hip_service.authorise_hi_request(
                db,
                facility_id=row.facility_id,
                consent_artefact_id=row.consent_artefact_id,
                requested_hi_types=list(row.requested_hi_types),
                requested_from=row.requested_from,
                requested_to=row.requested_to,
            )
            contexts = await hip_service.list_care_contexts_for_transfer(
                db,
                facility_id=row.facility_id,
                abha_address=artefact.abha_address,
                authorisation=authorisation,
            )
            if not contexts:
                raise TransferError("Consent covers no linked clinical care contexts")
            facility = await db.get(Facility, row.facility_id)
            if facility is None:
                raise TransferError("Facility no longer exists")
            hiu_public, hiu_nonce, key_expiry = _hiu_key_material(row)
            pages = list(
                (
                    await db.execute(
                        select(AbdmHipTransferPage)
                        .where(
                            AbdmHipTransferPage.request_id == row.id,
                        )
                        .order_by(AbdmHipTransferPage.page_number)
                    )
                )
                .scalars()
                .all()
            )
            if not pages:
                # Freeze every page before the first HTTP call. A later process
                # uses these exact encrypted bytes, IDs and pageCount.
                for page_number, context in enumerate(contexts):
                    facts = await _clinical_facts(db, context, facility=facility)
                    bundle = build_clinical_bundle(context.hi_type, **facts)
                    ciphertext, key_material, checksum = hip_service.encrypt_bundle_for_hiu(
                        bundle,
                        hiu_public_key_b64=hiu_public,
                        hiu_nonce_b64=hiu_nonce,
                    )
                    key_material["dhPublicKey"]["expiry"] = key_expiry
                    pages.append(
                        AbdmHipTransferPage(
                            id=uuid.uuid4(),
                            request_id=row.id,
                            facility_id=row.facility_id,
                            context_id=context.id,
                            document_at=context.document_at,
                            page_number=page_number,
                            payload={
                                "pageNumber": page_number,
                                "pageCount": len(contexts),
                                "transactionId": row.transaction_id,
                                "entries": [
                                    {
                                        "content": ciphertext,
                                        "media": _FHIR_MEDIA,
                                        "checksum": checksum,
                                        "careContextReference": context.reference,
                                    }
                                ],
                                "keyMaterial": key_material,
                            },
                        )
                    )
                db.add_all(pages)
                await db.commit()
            refused: list[str] = []
            for page in pages:
                reference = page.payload["entries"][0]["careContextReference"]
                if page.delivered_at is not None:
                    statuses.append(
                        {
                            "careContextReference": reference,
                            "hiStatus": "OK",
                            "description": "FHIR document transferred",
                        }
                    )
                    continue
                # A revocation can arrive while a previous HTTP page is in flight.
                # Refresh ORM state, not just SELECT the cached identity-map row.
                await db.refresh(artefact)
                current_authorisation = await hip_service.authorise_hi_request(
                    db,
                    facility_id=row.facility_id,
                    consent_artefact_id=row.consent_artefact_id,
                    requested_hi_types=list(row.requested_hi_types),
                    requested_from=row.requested_from,
                    requested_to=row.requested_to,
                )
                current_contexts = await hip_service.list_care_contexts_for_transfer(
                    db,
                    facility_id=row.facility_id,
                    abha_address=artefact.abha_address,
                    authorisation=current_authorisation,
                )
                current_context = next(
                    (item for item in current_contexts if item.id == page.context_id), None
                )
                if current_context is None or _aware(current_context.document_at) != _aware(
                    page.document_at
                ):
                    raise TransferError("Care context is no longer authorised for transfer")
                await resolve_context_document(db, current_context)
                _hiu_key_material(row)
                try:
                    await _post_page(push_url, page.payload)
                except PageRefused:
                    refused.append(reference)
                    statuses.append(
                        {
                            "careContextReference": reference,
                            "hiStatus": "ERRORED",
                            "description": "The HIU refused this document",
                        }
                    )
                    continue
                page.delivered_at = datetime.now(UTC)
                row.bundles_sent = str(sum(item.delivered_at is not None for item in pages))
                await db.commit()
                statuses.append(
                    {
                        "careContextReference": reference,
                        "hiStatus": "DELIVERED",
                        "description": "FHIR document transferred",
                    }
                )
            delivered = sum(item.delivered_at is not None for item in pages)
            if not delivered:
                raise TransferError("The HIU refused every document")
            row.status = "delivered"
            row.bundles_sent = str(delivered)
            row.failure_reason = f"HIU refused: {', '.join(refused)}"[:500] if refused else None
            row.completed_at = datetime.now(UTC)
            await enqueue(db, kind="hip_notify", target_id=row.id, facility_id=row.facility_id)
            await db.commit()
        except Exception as exc:
            if retry_transport and isinstance(exc, TransientTransferError):
                row.failure_reason = f"Data push pending retry: {exc}"[:500]
                await db.commit()
                raise
            safe_reason = (
                str(exc)[:500]
                if isinstance(exc, TransferError | hip_service.HipError)
                else "Document preparation failed"
            )
            row.status = "failed"
            row.failure_reason = safe_reason
            row.completed_at = datetime.now(UTC)
            await enqueue(db, kind="hip_notify", target_id=row.id, facility_id=row.facility_id)
            await db.commit()
            log.error("ABDM transfer failed (%s)", type(exc).__name__)


async def abandon_transfer(request_id: uuid.UUID) -> bool:
    """Close a transfer whose push job ran out of retries, and tell ABDM.

    A dead hip_transfer job used to leave its request "transferring" with no
    notice (1 October 2026, request fa9976b2): the HIU waited for data that
    would never come. Mark it failed with the last push reason and queue the
    FAILED notification. Delivered or already-failed requests are left alone.
    """
    async with SessionLocal() as db:
        row = (
            await db.execute(
                select(AbdmHipHealthInformationRequest)
                .where(AbdmHipHealthInformationRequest.id == request_id)
                .with_for_update()
            )
        ).scalar_one_or_none()
        if row is None or row.status != "transferring":
            return False
        reason = (row.failure_reason or "").removeprefix("Data push pending retry: ")
        row.status = "failed"
        row.failure_reason = f"Data push abandoned after retries: {reason or 'no detail'}"[:500]
        row.completed_at = datetime.now(UTC)
        await enqueue(db, kind="hip_notify", target_id=row.id, facility_id=row.facility_id)
        await db.commit()
        return True


async def close_unacknowledged_request(request_id: uuid.UUID, reason: str) -> bool:
    """Fail a health-information request whose acknowledgement ABDM refused.

    The push starts only after ABDM accepts the acknowledgement, so a dead
    acknowledgement left the request "transferring" with nothing ever sent
    (6 Oct 2026: ABDM delivered request 49a2bc64 sixteen minutes after its
    own timestamp and answered the immediate reply with ABDM-1015 "Invalid
    Response"). No FAILED notification is queued: ABDM has already closed
    the transaction it would be addressed to.
    """
    async with SessionLocal() as db:
        row = (
            await db.execute(
                select(AbdmHipHealthInformationRequest)
                .where(AbdmHipHealthInformationRequest.id == request_id)
                .with_for_update()
            )
        ).scalar_one_or_none()
        # bundles_sent is a string column; anything but "0" means data left.
        if row is None or row.status != "transferring" or (row.bundles_sent or "0") != "0":
            return False
        row.status = "failed"
        row.failure_reason = f"ABDM did not accept the acknowledgement: {reason or 'no detail'}"[:500]
        row.completed_at = datetime.now(UTC)
        await db.commit()
        return True


async def abandon_exhausted_transfers(facility_id: uuid.UUID) -> int:
    """Reconcile transfers stranded by a dead push job before abandon_transfer existed."""
    async with SessionLocal() as db:
        stranded = (
            (
                await db.execute(
                    select(AbdmHipHealthInformationRequest.id)
                    .join(AbdmJob, AbdmJob.target_id == AbdmHipHealthInformationRequest.id)
                    .where(
                        AbdmHipHealthInformationRequest.facility_id == facility_id,
                        AbdmHipHealthInformationRequest.status == "transferring",
                        AbdmJob.kind == "hip_transfer",
                        AbdmJob.status == "dead",
                    )
                )
            )
            .scalars()
            .all()
        )
    return sum([await abandon_transfer(ident) for ident in stranded])


async def notify_transaction(request_id: uuid.UUID) -> None:
    async with SessionLocal() as db:
        row = await db.get(AbdmHipHealthInformationRequest, request_id)
        if row is None or row.status not in {"delivered", "failed"}:
            raise TransferError("Transfer has no terminal delivery result")
        pages = (
            (
                await db.execute(
                    select(AbdmHipTransferPage)
                    .where(
                        AbdmHipTransferPage.request_id == row.id,
                    )
                    .order_by(AbdmHipTransferPage.page_number)
                )
            )
            .scalars()
            .all()
        )
        statuses = [
            {
                "careContextReference": p.payload["entries"][0]["careContextReference"],
                "hiStatus": "DELIVERED" if p.delivered_at else "ERRORED",
                "description": "FHIR document transferred"
                if p.delivered_at
                else "Document not transferred",
            }
            for p in pages
        ]
        if not statuses:
            # Refused before any page was built (no authorised author, say).
            # NHA kept refusing this notice when it named care context "", so
            # report each care context the consent covered. With none to
            # name, there is no valid notice to send.
            artefact = (
                await db.execute(
                    select(AbdmHipConsentArtefact).where(
                        AbdmHipConsentArtefact.consent_artefact_id == row.consent_artefact_id,
                        AbdmHipConsentArtefact.facility_id == row.facility_id,
                    )
                )
            ).scalar_one_or_none()
            references = hip_service.consented_care_contexts(
                artefact.raw_artefact if artefact else None
            )
            if not references:
                raise TransferError("Failed transfer has no care context to report against")
            statuses = [
                {
                    "careContextReference": reference,
                    "hiStatus": "ERRORED",
                    "description": "Health information transfer failed",
                }
                for reference in references
            ]
        await _notify_gateway(
            row,
            service_id=await service_id_for(db, row.facility_id, "hip"),
            session_status="TRANSFERRED" if row.status == "delivered" else "FAILED",
            statuses=statuses,
        )
