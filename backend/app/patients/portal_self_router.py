"""Patient-portal reads whose patient identity comes only from a verified binding."""
from __future__ import annotations

import uuid
from datetime import date, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import aliased

from app.appointments import requests as appointment_requests
from app.appointments.models import Appointment, AppointmentRequest
from app.auth.deps import CurrentDbUser, require_roles
from app.common.enums import AccessChannel, GrievanceType, ResultStatus
from app.common.idempotency import (
    check_idempotency,
    hash_request_body,
    missing_idempotency_key,
    record_idempotent_response,
)
from app.common.patient_scope import facility_today
from app.consent.models import ConsentPurpose, ConsentRecord, DataAccessLog
from app.departments.models import Department
from app.dpdp import service as dpdp
from app.dpdp.models import PatientGrievance
from app.opd.models import Encounter, Visit
from app.pathology.result_rows import result_rows
from app.patients.models import Patient, PatientPortalBinding
from app.patients.portal_router import ActivePatientBinding, DbSession
from app.users.models import Facility, User

router = APIRouter(
    prefix="/patient-portal/me",
    tags=["patient-portal"],
    dependencies=[Depends(require_roles("patient"))],
)


class MyAbhaOut(BaseModel):
    patient_id: uuid.UUID
    abha_number: str | None
    linked_at: datetime | None
    linked: bool


class MyConsentOut(BaseModel):
    id: uuid.UUID
    purpose_code: str
    purpose_description: str | None
    status: str
    granted_at: datetime
    expires_at: datetime | None
    scope: list[str] | None
    channel: str


class MyAccessItem(BaseModel):
    accessed_at: datetime
    staff_name: str | None
    role: str | None
    resource_type: str | None
    purpose_code: str | None
    access_channel: str
    emergency_access: bool


class MyAccessHistoryOut(BaseModel):
    total: int
    limit: int
    offset: int
    items: list[MyAccessItem]


async def _record_self_access(
    db: DbSession,
    *,
    caller: CurrentDbUser,
    binding: PatientPortalBinding,
    resource_type: str,
) -> None:
    db.add(
        DataAccessLog(
            id=uuid.uuid4(),
            user_id=caller.id,
            role="patient",
            resource_type=resource_type,
            resource_id=binding.patient_id,
            patient_id=binding.patient_id,
            purpose_code="self_review",
            access_channel=AccessChannel.API.value,
            emergency_access=False,
            consent_required=False,
            consent_verified=None,
        )
    )
    await db.flush()


@router.get("/abha", response_model=MyAbhaOut)
async def get_my_abha(
    binding: ActivePatientBinding,
    caller: CurrentDbUser,
    db: DbSession,
) -> MyAbhaOut:
    await _record_self_access(db, caller=caller, binding=binding, resource_type="abha_identity")
    patient = await db.get(Patient, binding.patient_id)
    return MyAbhaOut(
        patient_id=patient.id,
        abha_number=patient.abha_number,
        linked_at=patient.abha_linked_at,
        linked=patient.abha_number is not None,
    )


@router.get("/consents", response_model=list[MyConsentOut])
async def get_my_consents(
    binding: ActivePatientBinding,
    caller: CurrentDbUser,
    db: DbSession,
) -> list[MyConsentOut]:
    await _record_self_access(db, caller=caller, binding=binding, resource_type="consent_records")
    rows = (
        await db.execute(
            select(ConsentRecord, ConsentPurpose)
            .join(ConsentPurpose, ConsentPurpose.id == ConsentRecord.purpose_id)
            .where(ConsentRecord.patient_id == binding.patient_id)
            .order_by(ConsentRecord.granted_at.desc())
        )
    ).all()
    return [
        MyConsentOut(
            id=record.id,
            purpose_code=purpose.purpose_code,
            purpose_description=purpose.description,
            status=record.status,
            granted_at=record.granted_at,
            expires_at=record.expires_at,
            scope=record.scope,
            channel=record.channel,
        )
        for record, purpose in rows
    ]


@router.get("/access-history", response_model=MyAccessHistoryOut)
async def get_my_access_history(
    binding: ActivePatientBinding,
    caller: CurrentDbUser,
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
    include_self: Annotated[bool, Query()] = False,
) -> MyAccessHistoryOut:
    await _record_self_access(db, caller=caller, binding=binding, resource_type="data_access_log")
    if include_self:
        base = DataAccessLog.patient_id == binding.patient_id
    else:
        base = and_(
            DataAccessLog.patient_id == binding.patient_id,
            or_(DataAccessLog.purpose_code.is_(None), DataAccessLog.purpose_code != "self_review"),
            or_(DataAccessLog.role.is_(None), DataAccessLog.role != "patient"),
        )
    total = (
        await db.execute(select(func.count()).select_from(DataAccessLog).where(base))
    ).scalar_one()
    rows = (
        await db.execute(
            select(DataAccessLog, User.full_name)
            .outerjoin(User, User.id == DataAccessLog.user_id)
            .where(base)
            .order_by(DataAccessLog.accessed_at.desc())
            .limit(limit)
            .offset(offset)
        )
    ).all()
    return MyAccessHistoryOut(
        total=total,
        limit=limit,
        offset=offset,
        items=[
            MyAccessItem(
                accessed_at=entry.accessed_at,
                staff_name=staff_name,
                role=entry.role,
                resource_type=entry.resource_type,
                purpose_code=entry.purpose_code,
                access_channel=entry.access_channel,
                emergency_access=entry.emergency_access,
            )
            for entry, staff_name in rows
        ],
    )


class MyDocumentItem(BaseModel):
    id: uuid.UUID
    document_type: str  # prescription, lab_report, radiology, discharge_summary, vaccine
    title: str
    date: datetime
    doctor_name: str | None = None
    facility_name: str | None = None
    status: str = "released"
    summary: str
    details: Any | None = None


#: Only a verified result is the patient's to read. An entered result still
#: waits for a second lab professional.
_RELEASED_RESULTS = (ResultStatus.FINAL.value, ResultStatus.CORRECTED.value)


def _prescription_items(items) -> list[dict[str, Any]]:
    """What the doctor wrote. A field left empty stays empty: the portal used to
    show every medicine as "Oral, 5 days, after food"."""
    return [
        {
            "medicine_name": it.medicine_name,
            "dosage": it.dosage,
            "route": it.route,
            "frequency": it.frequency,
            "duration_days": it.duration_days,
            "instructions": it.instructions,
            "status": it.status,
        }
        for it in items
    ]


def _place(facility: Facility | None) -> str | None:
    """Block and district, the only address parts a facility record has."""
    if facility is None:
        return None
    return ", ".join(part for part in (facility.block, facility.district) if part) or None


class MyDocumentsOut(BaseModel):
    total: int
    limit: int
    offset: int
    items: list[MyDocumentItem]


def _age_text(patient: Patient, today: date) -> str | None:
    """Age today from the birth date; the age typed at the desk only when there is none."""
    if patient.dob is None:
        return f"{patient.age_years} years" if patient.age_years is not None else None
    months = (today.year - patient.dob.year) * 12 + today.month - patient.dob.month
    months = max(months - (today.day < patient.dob.day), 0)
    # A small child's age in years reads "0 years".
    if months < 24:
        return f"{months} month" if months == 1 else f"{months} months"
    return f"{months // 12} years"


class MyDocumentDetailOut(BaseModel):
    id: uuid.UUID
    document_type: str
    title: str
    date: datetime
    doctor_name: str | None = None
    facility_name: str | None = None
    facility_address: str | None = None
    patient_uhid: str | None = None
    # The temporary number, for a patient who has no permanent one yet.
    patient_thid: str | None = None
    patient_name: str
    patient_age_gender: str | None = None
    status: str = "released"
    summary: str
    content: dict[str, Any]
    verified_at: datetime | None = None


@router.get("/documents", response_model=MyDocumentsOut)
async def get_my_documents(
    binding: ActivePatientBinding,
    caller: CurrentDbUser,
    db: DbSession,
    category: Annotated[str | None, Query(description="Filter by type: all, prescription, lab_report, radiology, discharge_summary, vaccine")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> MyDocumentsOut:
    """Retrieve released clinical documents for the bound patient."""
    await _record_self_access(db, caller=caller, binding=binding, resource_type="clinical_documents")
    docs: list[MyDocumentItem] = []
    pid = binding.patient_id

    # 1. Prescriptions
    if not category or category in ("all", "prescription"):
        from app.orders.models import Prescription, PrescriptionItem
        rx_rows = (
            await db.execute(
                select(Prescription, User.full_name, Facility.name)
                .join(Encounter, Encounter.id == Prescription.encounter_id)
                .join(Visit, Visit.id == Encounter.visit_id)
                .outerjoin(User, User.id == Prescription.created_by)
                .outerjoin(Facility, Facility.id == Prescription.facility_id)
                .where(
                    Prescription.patient_id == pid, Prescription.facility_id == binding.facility_id,
                    Encounter.ended_at.is_not(None), Encounter.facility_id == binding.facility_id,
                    Visit.patient_id == pid, Visit.facility_id == binding.facility_id,
                )
                .order_by(Prescription.created_at.desc())
            )
        ).all()
        for rx, doc_name, fac_name in rx_rows:
            items = (
                await db.execute(
                    select(PrescriptionItem).where(PrescriptionItem.prescription_id == rx.id)
                )
            ).scalars().all()
            item_names = [it.medicine_name for it in items]
            summary = f"{len(items)} medication(s): {', '.join(item_names[:3])}"
            if len(items) > 3:
                summary += f" +{len(items) - 3} more"
            if rx.notes:
                summary += f" ({rx.notes})"
            docs.append(
                MyDocumentItem(
                    id=rx.id,
                    document_type="prescription",
                    title="Prescription",
                    date=rx.created_at,
                    doctor_name=doc_name,
                    facility_name=fac_name,
                    status="released",
                    summary=summary,
                    details=_prescription_items(items),
                )
            )

    # 2. Lab Reports
    if not category or category in ("all", "lab_report"):
        from app.orders.models import Order
        from app.pathology.models import LabOrderItem, LabResult
        lab_rows = (
            await db.execute(
                select(LabOrderItem, LabResult, Order, Facility.name, User.full_name)
                .join(Order, Order.id == LabOrderItem.order_id)
                .join(LabResult, LabResult.lab_order_item_id == LabOrderItem.id)
                .outerjoin(Facility, Facility.id == Order.facility_id)
                .outerjoin(User, User.id == Order.created_by)
                .where(
                    Order.patient_id == pid,
                    LabResult.is_current.is_(True),
                    Order.facility_id == binding.facility_id,
                    LabResult.status.in_(_RELEASED_RESULTS),
                )
                .order_by(LabResult.created_at.desc())
            )
        ).all()
        for item, result, order, fac_name, doc_name in lab_rows:
            docs.append(
                MyDocumentItem(
                    id=item.id,
                    document_type="lab_report",
                    title=f"Lab Report - {item.test_name}",
                    date=result.created_at,
                    doctor_name=doc_name,
                    facility_name=fac_name,
                    status="released",
                    summary=f"Sample: {item.sample_type} | Accession: {item.accession_number}",
                    details={"rows": result_rows(result.result_data)},
                )
            )

    # 3. Radiology Reports
    if not category or category in ("all", "radiology"):
        from app.orders.models import Order
        from app.radiology.models import RadiologyOrderItem, RadiologyReport
        rad_rows = (
            await db.execute(
                select(RadiologyOrderItem, RadiologyReport, Order, Facility.name, User.full_name)
                .join(Order, Order.id == RadiologyOrderItem.order_id)
                .join(RadiologyReport, RadiologyReport.radiology_order_item_id == RadiologyOrderItem.id)
                .outerjoin(Facility, Facility.id == Order.facility_id)
                .outerjoin(User, User.id == RadiologyReport.created_by)
                .where(
                    Order.patient_id == pid,
                    RadiologyReport.is_current.is_(True),
                    Order.facility_id == binding.facility_id,
                    RadiologyReport.status.in_(_RELEASED_RESULTS),
                )
                .order_by(RadiologyReport.created_at.desc())
            )
        ).all()
        for r_item, report, order, fac_name, doc_name in rad_rows:
            docs.append(
                MyDocumentItem(
                    id=r_item.id,
                    document_type="radiology",
                    title=f"Radiology - {r_item.modality.upper()} {r_item.scan_type}",
                    date=report.created_at,
                    doctor_name=doc_name,
                    facility_name=fac_name,
                    status="released",
                    summary=f"Impression: {report.impression[:160] if report.impression else 'Report available'}",
                    details={"findings": report.findings, "impression": report.impression, "modality": r_item.modality},
                )
            )

    # 4. Discharge Summaries
    if not category or category in ("all", "discharge_summary"):
        from app.admissions.models import Admission, Discharge
        dc_rows = (
            await db.execute(
                select(Discharge, Admission, Facility.name, User.full_name)
                .join(Admission, Admission.id == Discharge.admission_id)
                .join(Visit, Visit.id == Admission.visit_id)
                .outerjoin(Facility, Facility.id == Visit.facility_id)
                .outerjoin(User, User.id == Discharge.created_by)
                .where(Admission.patient_id == pid)
                .order_by(Discharge.discharged_at.desc())
            )
        ).all()
        for dc, adm, fac_name, doc_name in dc_rows:
            docs.append(
                MyDocumentItem(
                    id=dc.id,
                    document_type="discharge_summary",
                    title="Inpatient Discharge Summary",
                    date=dc.discharged_at,
                    doctor_name=doc_name,
                    facility_name=fac_name,
                    status="released",
                    summary=f"Discharge: {dc.discharge_type}. Follow-up: {dc.follow_up_date or 'As advised'}",
                    details={"summary": dc.discharge_summary, "discharge_type": dc.discharge_type, "follow_up_date": str(dc.follow_up_date) if dc.follow_up_date else None},
                )
            )

    # 5. Vaccination Certificates
    if not category or category in ("all", "vaccine"):
        from app.immunization.models import ImmunizationRecord, VaccineCatalogue
        vac_rows = (
            await db.execute(
                select(ImmunizationRecord, VaccineCatalogue, User.full_name)
                .join(VaccineCatalogue, VaccineCatalogue.id == ImmunizationRecord.vaccine_id)
                .outerjoin(User, User.id == ImmunizationRecord.administered_by)
                .where(ImmunizationRecord.patient_id == pid)
                .order_by(ImmunizationRecord.administered_at.desc())
            )
        ).all()
        for rec, cat, vac_name in vac_rows:
            docs.append(
                MyDocumentItem(
                    id=rec.id,
                    document_type="vaccine",
                    title=f"Immunization - {cat.name}",
                    date=rec.administered_at,
                    doctor_name=vac_name,
                    facility_name=None,
                    status="released",
                    summary=f"Dose {rec.dose_number} | Batch {rec.batch_number} | Route: {rec.route or cat.route}",
                    details={
                        "vaccine_name": cat.name,
                        "target_disease": cat.target_disease,
                        "dose_number": rec.dose_number,
                        "batch_number": rec.batch_number,
                        "manufacturer": rec.manufacturer,
                        "site": rec.site,
                        "route": rec.route,
                        "expiry_date": str(rec.expiry_date),
                    },
                )
            )

    # Sort all documents chronologically descending
    def _doc_sort_key(d: MyDocumentItem) -> datetime:
        dt = d.date
        return dt.replace(tzinfo=datetime.now().astimezone().tzinfo) if dt.tzinfo is None else dt

    docs.sort(key=_doc_sort_key, reverse=True)
    total = len(docs)
    paginated = docs[offset : offset + limit]

    return MyDocumentsOut(
        total=total,
        limit=limit,
        offset=offset,
        items=paginated,
    )


@router.get("/documents/{doc_type}/{doc_id}", response_model=MyDocumentDetailOut)
async def get_my_document_detail(
    doc_type: str,
    doc_id: uuid.UUID,
    binding: ActivePatientBinding,
    current_user: CurrentDbUser,
    db: DbSession,
) -> MyDocumentDetailOut:
    """Retrieve detailed view and printable record of a specific clinical document."""
    from fastapi import HTTPException
    await _record_self_access(
        db, caller=current_user, binding=binding, resource_type=f"clinical_document_{doc_type}"
    )
    pid = binding.patient_id
    patient = await db.get(Patient, pid)
    if patient is None:
        raise HTTPException(status_code=404, detail={"code": "patient_not_found", "message": "Patient not found"})

    facility = await db.get(Facility, binding.facility_id)
    place = _place(facility)
    age_gender = " / ".join(part for part in (
        _age_text(patient, await facility_today(db, binding.facility_id)),
        patient.sex.capitalize() if patient.sex else None,
    ) if part) or None

    if doc_type == "prescription":
        from app.orders.models import Prescription, PrescriptionItem
        rx_row = (
            await db.execute(
                select(Prescription, User.full_name, Facility.name)
                .join(Encounter, Encounter.id == Prescription.encounter_id)
                .join(Visit, Visit.id == Encounter.visit_id)
                .outerjoin(User, User.id == Prescription.created_by)
                .outerjoin(Facility, Facility.id == Prescription.facility_id)
                .where(
                    Prescription.id == doc_id, Prescription.patient_id == pid,
                    Prescription.facility_id == binding.facility_id,
                    Encounter.ended_at.is_not(None), Encounter.facility_id == binding.facility_id,
                    Visit.patient_id == pid, Visit.facility_id == binding.facility_id,
                )
            )
        ).first()
        if rx_row is None:
            raise HTTPException(status_code=404, detail={"code": "document_not_found", "message": "Prescription not found"})
        rx, doc_name, fac_name = rx_row
        items = (
            await db.execute(select(PrescriptionItem).where(PrescriptionItem.prescription_id == rx.id))
        ).scalars().all()
        return MyDocumentDetailOut(
            id=rx.id,
            document_type="prescription",
            title="Prescription",
            date=rx.created_at,
            doctor_name=doc_name,
            facility_name=fac_name,
            facility_address=place,
            patient_uhid=patient.uhid,
            patient_thid=patient.thid,
            patient_name=patient.full_name,
            patient_age_gender=age_gender,
            status="released",
            summary=f"{len(items)} medication(s) prescribed",
            content={
                "notes": rx.notes,
                "items": _prescription_items(items),
            },
            verified_at=rx.created_at,
        )

    elif doc_type == "lab_report":
        from app.orders.models import Order
        from app.pathology.models import LabOrderItem, LabResult
        row = (
            await db.execute(
                select(LabOrderItem, LabResult, Order, Facility.name, User.full_name)
                .join(Order, Order.id == LabOrderItem.order_id)
                .join(LabResult, LabResult.lab_order_item_id == LabOrderItem.id)
                .outerjoin(Facility, Facility.id == Order.facility_id)
                .outerjoin(User, User.id == Order.created_by)
                .where(
                    LabOrderItem.id == doc_id, Order.patient_id == pid,
                    Order.facility_id == binding.facility_id,
                    LabResult.is_current.is_(True), LabResult.status.in_(_RELEASED_RESULTS),
                )
            )
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail={"code": "document_not_found", "message": "Lab report not found"})
        item, result, order, fac_name, doc_name = row
        return MyDocumentDetailOut(
            id=item.id,
            document_type="lab_report",
            title=f"Diagnostic Laboratory Report - {item.test_name}",
            date=result.created_at,
            doctor_name=doc_name,
            facility_name=fac_name,
            facility_address=place,
            patient_uhid=patient.uhid,
            patient_thid=patient.thid,
            patient_name=patient.full_name,
            patient_age_gender=age_gender,
            status="released",
            summary=f"Accession: {item.accession_number} | Specimen: {item.sample_type}",
            content={
                "test_name": item.test_name,
                "test_code": item.test_code,
                "sample_type": item.sample_type,
                "accession_number": item.accession_number,
                "collected_at": str(item.collected_at) if item.collected_at else None,
                "rows": result_rows(result.result_data),
                "remarks": result.remarks,
            },
            verified_at=result.created_at,
        )

    elif doc_type == "radiology":
        from app.orders.models import Order
        from app.radiology.models import RadiologyOrderItem, RadiologyReport
        row = (
            await db.execute(
                select(RadiologyOrderItem, RadiologyReport, Order, Facility.name, User.full_name)
                .join(Order, Order.id == RadiologyOrderItem.order_id)
                .join(RadiologyReport, RadiologyReport.radiology_order_item_id == RadiologyOrderItem.id)
                .outerjoin(Facility, Facility.id == Order.facility_id)
                .outerjoin(User, User.id == RadiologyReport.created_by)
                .where(
                    RadiologyOrderItem.id == doc_id, Order.patient_id == pid,
                    Order.facility_id == binding.facility_id,
                    RadiologyReport.is_current.is_(True), RadiologyReport.status.in_(_RELEASED_RESULTS),
                )
            )
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail={"code": "document_not_found", "message": "Radiology report not found"})
        r_item, report, order, fac_name, doc_name = row
        return MyDocumentDetailOut(
            id=r_item.id,
            document_type="radiology",
            title=f"Radiology Imaging Report - {r_item.modality.upper()} {r_item.scan_type}",
            date=report.created_at,
            doctor_name=doc_name,
            facility_name=fac_name,
            facility_address=place,
            patient_uhid=patient.uhid,
            patient_thid=patient.thid,
            patient_name=patient.full_name,
            patient_age_gender=age_gender,
            status="released",
            summary=f"Modality: {r_item.modality.upper()} | Accession: {r_item.accession_number}",
            content={
                "modality": r_item.modality,
                "scan_type": r_item.scan_type,
                "accession_number": r_item.accession_number,
                "findings": report.findings,
                "impression": report.impression,
            },
            verified_at=report.created_at,
        )

    elif doc_type == "discharge_summary":
        from app.admissions.models import Admission, Discharge
        row = (
            await db.execute(
                select(Discharge, Admission, Facility.name, User.full_name)
                .join(Admission, Admission.id == Discharge.admission_id)
                .join(Visit, Visit.id == Admission.visit_id)
                .outerjoin(Facility, Facility.id == Visit.facility_id)
                .outerjoin(User, User.id == Discharge.created_by)
                .where(Discharge.id == doc_id, Admission.patient_id == pid)
            )
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail={"code": "document_not_found", "message": "Discharge summary not found"})
        dc, adm, fac_name, doc_name = row
        return MyDocumentDetailOut(
            id=dc.id,
            document_type="discharge_summary",
            title="Inpatient Discharge Summary",
            date=dc.discharged_at,
            doctor_name=doc_name,
            facility_name=fac_name,
            facility_address=place,
            patient_uhid=patient.uhid,
            patient_thid=patient.thid,
            patient_name=patient.full_name,
            patient_age_gender=age_gender,
            status="released",
            summary=f"Disposition: {dc.discharge_type}",
            content={
                "admitted_at": adm.admitted_at.isoformat() if adm.admitted_at else None,
                "discharged_at": dc.discharged_at.isoformat(),
                "reason": adm.reason,
                "discharge_type": dc.discharge_type,
                "discharge_summary": dc.discharge_summary,
                "follow_up_date": str(dc.follow_up_date) if dc.follow_up_date else None,
            },
            verified_at=dc.discharged_at,
        )

    elif doc_type == "vaccine":
        from app.immunization.models import ImmunizationRecord, VaccineCatalogue
        row = (
            await db.execute(
                select(ImmunizationRecord, VaccineCatalogue, User.full_name)
                .join(VaccineCatalogue, VaccineCatalogue.id == ImmunizationRecord.vaccine_id)
                .outerjoin(User, User.id == ImmunizationRecord.administered_by)
                .where(ImmunizationRecord.id == doc_id, ImmunizationRecord.patient_id == pid)
            )
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail={"code": "document_not_found", "message": "Immunization record not found"})
        rec, cat, vac_name = row
        return MyDocumentDetailOut(
            id=rec.id,
            document_type="vaccine",
            title=f"Immunization record - {cat.name}",
            date=rec.administered_at,
            doctor_name=vac_name,
            facility_name=facility.name if facility is not None else None,
            facility_address=place,
            patient_uhid=patient.uhid,
            patient_thid=patient.thid,
            patient_name=patient.full_name,
            patient_age_gender=age_gender,
            status="released",
            summary=f"Vaccine: {cat.name} (Dose {rec.dose_number})",
            content={
                "vaccine_name": cat.name,
                "vaccine_code": cat.code,
                "target_disease": cat.target_disease,
                "dose_number": rec.dose_number,
                "batch_number": rec.batch_number,
                "manufacturer": rec.manufacturer,
                "route": rec.route or cat.route,
                "site": rec.site or cat.site,
                "expiry_date": str(rec.expiry_date) if rec.expiry_date else None,
            },
            verified_at=rec.administered_at,
        )

    else:
        raise HTTPException(status_code=400, detail={"code": "invalid_doc_type", "message": f"Invalid document type '{doc_type}'"})


# ---------------- Data protection: who to write to, and concerns ----------------


class MyConcernIn(BaseModel):
    concern_type: GrievanceType
    description: str = Field(min_length=1, max_length=2000)

    @field_validator("description")
    @classmethod
    def not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("must not be blank")
        return value.strip()


class MyConcernOut(BaseModel):
    id: uuid.UUID
    number: str
    concern_type: str
    description: str
    status: str
    created_at: datetime
    answer_by: datetime
    resolution: str | None


class MyDataProtectionOut(BaseModel):
    #: Both empty when the hospital has published no officer.
    officer_name: str | None
    officer_contact: str | None
    #: Days the hospital has to answer a concern.
    response_days: int
    concerns: list[MyConcernOut]


def _concern(row: PatientGrievance) -> MyConcernOut:
    return MyConcernOut(
        id=row.id, number=row.grievance_number, concern_type=row.grievance_type,
        description=row.description, status=row.status, created_at=row.created_at,
        answer_by=row.due_at, resolution=row.resolution,
    )


@router.get("/data-protection", response_model=MyDataProtectionOut)
async def my_data_protection(binding: ActivePatientBinding, db: DbSession) -> MyDataProtectionOut:
    name = contact = None
    try:
        officer = await dpdp.get_active_dpo(db, facility_id=binding.facility_id)
    except dpdp.DpoNotFound:
        officer = None
    if officer is not None and officer.contact_published:
        name = (await dpdp.staff_names(db, [officer.user_id])).get(officer.user_id)
        contact = officer.published_contact
    return MyDataProtectionOut(
        officer_name=name, officer_contact=contact,
        response_days=dpdp.GRIEVANCE_RESPONSE_DAYS,
        concerns=[_concern(row) for row in await dpdp.patient_concerns(db, patient_id=binding.patient_id)],
    )


@router.post("/concerns", status_code=201, response_model=MyConcernOut)
async def raise_my_concern(
    payload: MyConcernIn,
    binding: ActivePatientBinding,
    caller: CurrentDbUser,
    db: DbSession,
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> MyConcernOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    endpoint = "POST /patient-portal/me/concerns"
    cached = await check_idempotency(db, idempotency_key, endpoint, hash_request_body(payload), caller.id)
    if cached is not None:
        return MyConcernOut.model_validate(cached.response_body)
    try:
        row = await dpdp.raise_patient_concern(
            db, patient_id=binding.patient_id, facility_id=binding.facility_id, actor_id=caller.id,
            grievance_type=payload.concern_type, description=payload.description,
        )
    except dpdp.GrievanceConflict as exc:
        raise HTTPException(409, {
            "code": exc.code,
            "message": f"You already have {dpdp.MAX_OPEN_PATIENT_CONCERNS} concerns waiting for an answer.",
        }) from None
    out = _concern(row)
    await record_idempotent_response(db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), caller.id)
    return out


# ---------------- Appointment requests (0102) ----------------
#
# The patient asks; reception books. The patient chooses a department, a date
# and morning or afternoon, never a clock time: HealthDoc records shift names,
# not clinic hours (see app/appointments/requests.py).


class MyDepartmentOut(BaseModel):
    id: uuid.UUID
    name: str
    name_hi: str | None


class MyAppointmentRequestIn(BaseModel):
    department_id: uuid.UUID
    preferred_date: date
    session: Literal["morning", "afternoon"]
    is_teleconsult: bool = False
    reason: str | None = Field(default=None, max_length=500)


class MyAppointmentRequestOut(BaseModel):
    id: uuid.UUID
    department_name: str
    preferred_date: date
    session: str
    is_teleconsult: bool
    reason: str | None
    status: str
    decline_reason: str | None
    created_at: datetime
    #: Filled once reception confirms.
    appointment_date: date | None = None
    start_time: str | None = None
    doctor_name: str | None = None
    teleconsult_status: str | None = None
    appointment_status: str | None = None
    cancellation_reason: str | None = None


def _refused(exc: appointment_requests.RequestError) -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message})


async def _my_requests(db: DbSession, patient_id: uuid.UUID, only: uuid.UUID | None = None) -> list[MyAppointmentRequestOut]:
    doctor = aliased(User)
    stmt = (
        select(AppointmentRequest, Department.name, Appointment, doctor.full_name)
        .join(Department, Department.id == AppointmentRequest.department_id)
        .outerjoin(Appointment, Appointment.id == AppointmentRequest.appointment_id)
        .outerjoin(doctor, doctor.id == Appointment.doctor_user_id)
        .where(AppointmentRequest.patient_id == patient_id)
        .order_by(AppointmentRequest.created_at.desc())
        .limit(50)
    )
    if only is not None:
        stmt = stmt.where(AppointmentRequest.id == only)
    return [
        MyAppointmentRequestOut(
            id=req.id, department_name=dept, preferred_date=req.preferred_date, session=req.session,
            is_teleconsult=req.is_teleconsult, reason=req.reason, status=req.status,
            decline_reason=req.decline_reason, created_at=req.created_at,
            appointment_date=appt.appointment_date if appt else None,
            start_time=appt.start_time if appt else None,
            doctor_name=doctor_name,
            teleconsult_status=appt.teleconsult_status if appt else None,
            appointment_status=appt.status if appt else None,
            cancellation_reason=appt.cancellation_reason if appt else None,
        )
        for req, dept, appt, doctor_name in (await db.execute(stmt)).all()
    ]


@router.get("/appointment-departments", response_model=list[MyDepartmentOut])
async def my_appointment_departments(binding: ActivePatientBinding, db: DbSession) -> list[MyDepartmentOut]:
    departments = await appointment_requests.bookable_departments(db, binding.facility_id)
    return [MyDepartmentOut(id=d.id, name=d.name, name_hi=d.name_hi) for d in departments]


@router.get("/appointment-requests", response_model=list[MyAppointmentRequestOut])
async def my_appointment_requests(binding: ActivePatientBinding, db: DbSession) -> list[MyAppointmentRequestOut]:
    return await _my_requests(db, binding.patient_id)


@router.post("/appointment-requests", status_code=201, response_model=MyAppointmentRequestOut)
async def request_appointment(
    payload: MyAppointmentRequestIn,
    binding: ActivePatientBinding,
    caller: CurrentDbUser,
    db: DbSession,
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> MyAppointmentRequestOut:
    if not idempotency_key:
        raise missing_idempotency_key()
    endpoint = "POST /patient-portal/me/appointment-requests"
    cached = await check_idempotency(db, idempotency_key, endpoint, hash_request_body(payload), caller.id)
    if cached is not None:
        return MyAppointmentRequestOut.model_validate(cached.response_body)
    try:
        created = await appointment_requests.create_request(
            db, facility_id=binding.facility_id, patient_id=binding.patient_id, requested_by=caller.id,
            department_id=payload.department_id, preferred_date=payload.preferred_date, session=payload.session,
            is_teleconsult=payload.is_teleconsult, reason=payload.reason,
            today=await facility_today(db, binding.facility_id),
        )
    except appointment_requests.RequestError as exc:
        raise _refused(exc) from None
    [out] = await _my_requests(db, binding.patient_id, only=created.id)
    await record_idempotent_response(db, idempotency_key, endpoint, 201, out.model_dump(mode="json"), caller.id)
    return out


class MyAppointmentCancelIn(BaseModel):
    reason: str | None = Field(default=None, max_length=300)


@router.post("/appointment-requests/{request_id}/cancel-appointment", response_model=MyAppointmentRequestOut)
async def cancel_my_appointment(
    request_id: uuid.UUID, binding: ActivePatientBinding, db: DbSession,
    payload: MyAppointmentCancelIn | None = None,
) -> MyAppointmentRequestOut:
    """Cancelling twice is refused rather than repeated, so a retry is harmless."""
    try:
        await appointment_requests.cancel_by_patient(
            db, request_id, patient_id=binding.patient_id, facility_id=binding.facility_id,
            reason=payload.reason if payload else None,
            today=await facility_today(db, binding.facility_id),
        )
    except appointment_requests.RequestError as exc:
        raise _refused(exc) from None
    [out] = await _my_requests(db, binding.patient_id, only=request_id)
    return out


@router.post("/appointment-requests/{request_id}/withdraw", response_model=MyAppointmentRequestOut)
async def withdraw_appointment_request(
    request_id: uuid.UUID, binding: ActivePatientBinding, db: DbSession,
) -> MyAppointmentRequestOut:
    """Withdrawing twice is refused rather than repeated, so a retry is harmless."""
    try:
        await appointment_requests.withdraw(
            db, request_id, patient_id=binding.patient_id, facility_id=binding.facility_id
        )
    except appointment_requests.RequestError as exc:
        raise _refused(exc) from None
    [out] = await _my_requests(db, binding.patient_id, only=request_id)
    return out
