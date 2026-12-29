"""Immunization service (HD-29)."""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.users.models import Facility
from app.immunization.models import ImmunizationRecord, VaccineCatalogue
from app.immunization.schemas import (
    DueVaccineItem,
    ImmunizationCertificateOut,
    ImmunizationRecordCreate,
    ImmunizationRecordOut,
    PatientImmunizationScheduleOut,
)
from app.patients.models import Patient
from app.common.patient_scope import (
    actor_facility, require_patient_scope, facility_timezone, facility_today,
)

DEFAULT_NATIONAL_VACCINES = [
    {
        "code": "BCG",
        "name": "Bacillus Calmette–Guérin (BCG)",
        "target_disease": "Tuberculosis",
        "standard_doses": 1,
        "min_age_days": 0,
        "max_age_days": 365,
        "route": "intradermal",
        "site": "left_upper_arm",
        "dose_quantity": "0.05 ml",
    },
    {
        "code": "OPV-0",
        "name": "Oral Polio Vaccine Birth Dose",
        "target_disease": "Poliomyelitis",
        "standard_doses": 1,
        "min_age_days": 0,
        "max_age_days": 15,
        "route": "oral",
        "site": "oral",
        "dose_quantity": "2 drops",
    },
    {
        "code": "HEPB-0",
        "name": "Hepatitis B Birth Dose",
        "target_disease": "Hepatitis B",
        "standard_doses": 1,
        "min_age_days": 0,
        "max_age_days": 1,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "PENTAVALENT-1",
        "name": "Pentavalent Dose 1 (DPT + HepB + Hib)",
        "target_disease": "Diphtheria, Pertussis, Tetanus, Hep B, Hib",
        "standard_doses": 1,
        "min_age_days": 42,
        "max_age_days": 365,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "ROTA-1",
        "name": "Rotavirus Vaccine Dose 1",
        "target_disease": "Rotavirus Diarrhoea",
        "standard_doses": 1,
        "min_age_days": 42,
        "max_age_days": 365,
        "route": "oral",
        "site": "oral",
        "dose_quantity": "5 drops",
    },
    {
        "code": "PCV-1",
        "name": "Pneumococcal Conjugate Vaccine Dose 1",
        "target_disease": "Pneumococcal Disease",
        "standard_doses": 1,
        "min_age_days": 42,
        "max_age_days": 365,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "MEASLES-1",
        "name": "Measles & Rubella (MR) Dose 1",
        "target_disease": "Measles, Rubella",
        "standard_doses": 1,
        "min_age_days": 270,
        "max_age_days": 1825,
        "route": "subcutaneous",
        "site": "right_upper_arm",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "DPT-BOOSTER-1",
        "name": "DPT Booster 1",
        "target_disease": "Diphtheria, Pertussis, Tetanus",
        "standard_doses": 1,
        "min_age_days": 480,
        "max_age_days": 2555,
        "route": "intramuscular",
        "site": "anterolateral_thigh",
        "dose_quantity": "0.5 ml",
    },
    {
        "code": "TD",
        "name": "Tetanus and Adult Diphtheria (Td)",
        "target_disease": "Tetanus, Diphtheria",
        "standard_doses": 1,
        "min_age_days": 3650,
        "max_age_days": None,
        "route": "intramuscular",
        "site": "upper_arm",
        "dose_quantity": "0.5 ml",
    },
]


async def ensure_catalogue_seeded(db: AsyncSession) -> None:
    """Insert any default vaccine whose code is missing.

    Run by the seed script, never by a request. When the first read of an
    empty catalogue seeded it, two simultaneous first reads both saw it empty
    and the second insert failed on the unique code: a 500 on a GET.
    Flushes only; the caller owns the transaction.
    """
    existing = set((await db.execute(select(VaccineCatalogue.code))).scalars().all())
    for item in DEFAULT_NATIONAL_VACCINES:
        if item["code"] not in existing:
            db.add(VaccineCatalogue(id=uuid.uuid4(), **item))
    await db.flush()


async def get_catalogue(db: AsyncSession) -> list[VaccineCatalogue]:
    res = await db.execute(
        select(VaccineCatalogue).where(VaccineCatalogue.is_active == True).order_by(VaccineCatalogue.min_age_days)
    )
    return list(res.scalars().all())


async def _patient_records(db: AsyncSession, patient_id: uuid.UUID) -> list[ImmunizationRecordOut]:
    """Every recorded dose, oldest first, with the vaccine named as well as coded."""
    rows = await db.execute(
        select(ImmunizationRecord, VaccineCatalogue.name)
        .join(VaccineCatalogue, VaccineCatalogue.id == ImmunizationRecord.vaccine_id)
        .where(ImmunizationRecord.patient_id == patient_id)
        .order_by(ImmunizationRecord.administered_at)
    )
    return [
        ImmunizationRecordOut.model_validate(record).model_copy(update={"vaccine_name": name})
        for record, name in rows.all()
    ]


async def get_patient_schedule(db: AsyncSession, patient_id: uuid.UUID) -> PatientImmunizationScheduleOut:
    pat_res = await db.execute(select(Patient).where(Patient.id == patient_id))
    patient = pat_res.scalar_one_or_none()
    if not patient:
        raise ValueError(f"Patient {patient_id} not found")

    records = await _patient_records(db, patient_id)
    administered_map: dict[str, set[int]] = {}
    for r in records:
        administered_map.setdefault(r.vaccine_code.upper(), set()).add(r.dose_number)

    cat = await get_catalogue(db)
    due_items: list[DueVaccineItem] = []

    today = await facility_today(db, patient.facility_id)
    dob = patient.dob
    age_days = (today - dob).days if dob else None
    effective_age_days = (
        age_days
        if age_days is not None
        else (patient.age_years * 365 if patient.age_years is not None else None)
    )

    for vac in cat:
        # Exclude paediatric / age-capped vaccines once the patient is past max_age_days.
        if (
            vac.max_age_days is not None
            and effective_age_days is not None
            and effective_age_days > vac.max_age_days
        ):
            continue
        vcode = vac.code.upper()
        done_doses = administered_map.get(vcode, set())
        for d in range(1, vac.standard_doses + 1):
            if d not in done_doses:
                due_date = None
                status = "due"
                if dob:
                    due_date = dob + timedelta(days=vac.min_age_days)
                    if today < due_date:
                        status = "upcoming"
                    elif today > due_date + timedelta(days=30):
                        status = "overdue"
                    else:
                        status = "due"
                due_items.append(
                    DueVaccineItem(
                        vaccine_code=vac.code,
                        vaccine_name=vac.name,
                        dose_number=d,
                        target_disease=vac.target_disease,
                        min_age_days=vac.min_age_days,
                        status=status,
                        due_date=due_date,
                    )
                )

    return PatientImmunizationScheduleOut(
        patient_id=patient.id,
        patient_name=patient.full_name,
        dob=patient.dob,
        age_days=age_days,
        administered=records,
        due=due_items,
    )


async def record_administration(
    db: AsyncSession, payload: ImmunizationRecordCreate, user_id: uuid.UUID
) -> ImmunizationRecordOut:
    facility_id = await actor_facility(db, user_id)
    await require_patient_scope(db, payload.patient_id, facility_id)
    vac_res = await db.execute(
        select(VaccineCatalogue).where(VaccineCatalogue.code.ilike(payload.vaccine_code.strip()))
    )
    vaccine = vac_res.scalar_one_or_none()
    if not vaccine or not vaccine.is_active:
        raise ValueError(f"Vaccine with code {payload.vaccine_code} not found in catalogue")

    administered = payload.administered_at or datetime.now(timezone.utc)
    if administered.tzinfo is None:
        administered = administered.replace(tzinfo=timezone.utc)
    administration_date = administered.astimezone(await facility_timezone(db, facility_id)).date()
    if administered > datetime.now(timezone.utc):
        raise ValueError("The dose cannot be dated in the future.")
    if payload.expiry_date < administration_date:
        raise ValueError("This batch had already expired on the day of the dose. Check both dates.")
    born = await db.scalar(select(Patient.dob).where(Patient.id == payload.patient_id))
    if born is not None and administration_date < born:
        raise ValueError(f"The dose cannot be dated before the patient was born ({born:%d %b %Y}).")
    if not payload.batch_number.strip():
        raise ValueError("Batch number is required")

    duplicate_dose = (
        await db.execute(
            select(ImmunizationRecord.id).where(
                ImmunizationRecord.patient_id == payload.patient_id,
                ImmunizationRecord.vaccine_code == vaccine.code,
                ImmunizationRecord.dose_number == payload.dose_number,
            ).limit(1)
        )
    ).scalar_one_or_none()
    if duplicate_dose is not None:
        from fastapi import HTTPException, status

        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "duplicate_immunization_dose",
                "message": f"{vaccine.name} (Dose {payload.dose_number}) has already been recorded for this patient.",
            },
        )
    rec = ImmunizationRecord(
        id=uuid.uuid4(),
        patient_id=payload.patient_id,
        vaccine_id=vaccine.id,
        vaccine_code=vaccine.code,
        dose_number=payload.dose_number,
        administered_at=administered,
        batch_number=payload.batch_number.strip(),
        expiry_date=payload.expiry_date,
        manufacturer=payload.manufacturer,
        site=payload.site or vaccine.site,
        route=payload.route or vaccine.route,
        administered_by=user_id,
        adverse_reaction=payload.adverse_reaction,
        notes=payload.notes,
    )
    db.add(rec)
    await db.flush()
    await db.refresh(rec)
    from app.integrations.abdm.hip.publisher import publish_immunization

    # Offered to the patient's ABHA in the same transaction as the dose, like
    # a closed consultation; nothing is sent until the patient links it.
    await publish_immunization(db, rec, facility_id=facility_id, actor_id=user_id)
    return ImmunizationRecordOut.model_validate(rec).model_copy(update={"vaccine_name": vaccine.name})


async def generate_certificate(
    db: AsyncSession, patient_id: uuid.UUID, facility_id: uuid.UUID | None
) -> ImmunizationCertificateOut:
    await require_patient_scope(db, patient_id, facility_id)
    pat_res = await db.execute(select(Patient).where(Patient.id == patient_id))
    patient = pat_res.scalar_one_or_none()
    if not patient:
        raise ValueError(f"Patient {patient_id} not found")

    records = await _patient_records(db, patient_id)

    facility_name = "HealthDoc General Hospital"
    if facility_id:
        f_res = await db.execute(select(Facility).where(Facility.id == facility_id))
        fac = f_res.scalar_one_or_none()
        if fac:
            facility_name = fac.name

    # The hospital's date: before 5:30 am the UTC one is yesterday's, beside today's "Issued".
    issued_on = await facility_today(db, facility_id) if facility_id else datetime.now(timezone.utc).date()
    cert_id = f"IMM-CERT-{str(patient.id)[:8].upper()}-{issued_on:%Y%m%d}"

    return ImmunizationCertificateOut(
        patient_id=patient.id,
        uhid=patient.uhid,
        patient_name=patient.full_name,
        dob=patient.dob,
        gender=getattr(patient, "sex", None),
        abha_number=getattr(patient, "abha_number", None),
        facility_name=facility_name,
        certificate_id=cert_id,
        generated_at=datetime.now(timezone.utc),
        records=records,
    )
