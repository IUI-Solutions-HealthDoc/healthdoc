"""Blood bank service (HD-29)."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import write_audit_log
from app.blood_bank.models import BloodCrossmatch, BloodDonor, BloodUnit
from app.blood_bank.schemas import (
    BloodComponentSplitRequest,
    BloodCrossmatchCreate,
    BloodCrossmatchOut,
    BloodDonorCreate,
    BloodDonorOut,
    BloodDonorUpdate,
    BloodIssueRequest,
    BloodReactionRequest,
    BloodUnitCreate,
    BloodUnitOut,
    BloodUnitUpdate,
    normalise_blood_group,
)
from app.common.enums import BloodComponentType, BloodUnitStatus
from app.common.patient_scope import actor_facility, facility_today, require_patient_scope
from app.patients.models import Patient
from app.users.models import User

# Cellular (RBC / Whole Blood / Platelets) ABO compatibility: donor ABO -> allowed recipient ABOs
_RBC_ABO_MATRIX: dict[str, set[str]] = {
    "o": {"o", "a", "b", "ab"},
    "a": {"a", "ab"},
    "b": {"b", "ab"},
    "ab": {"ab"},
}

# Plasma (FFP / Cryoprecipitate) ABO compatibility: donor ABO -> allowed recipient ABOs
_PLASMA_ABO_MATRIX: dict[str, set[str]] = {
    "ab": {"o", "a", "b", "ab"},
    "a": {"a", "o"},
    "b": {"b", "o"},
    "o": {"o"},
}


def _parse_abo_rh(code: str) -> tuple[str, str]:
    normalized = normalise_blood_group(code)
    if not normalized or "_" not in normalized:
        raise ValueError(f"Unrecognised blood group: {code}")
    abo, rh = normalized.split("_", 1)
    return abo, rh


def is_abo_rh_compatible(
    donor_blood_group: str,
    recipient_blood_group: str,
    component_type: str = BloodComponentType.WHOLE_BLOOD.value,
) -> bool:
    """Server-side ABO/Rh transfusion compatibility matrix."""
    d_abo, d_rh = _parse_abo_rh(donor_blood_group)
    r_abo, r_rh = _parse_abo_rh(recipient_blood_group)

    if component_type in (BloodComponentType.FFP.value, BloodComponentType.CRYOPRECIPITATE.value):
        return r_abo in _PLASMA_ABO_MATRIX[d_abo]

    if r_abo not in _RBC_ABO_MATRIX[d_abo]:
        return False
    # Rh-negative recipient must not receive Rh-positive cellular units
    if d_rh == "pos" and r_rh == "neg":
        return False
    return True


def donor_scope(facility_id: uuid.UUID):
    # Legacy blood tables have no facility column. Scope through the recorded
    # creator, not caller-supplied donor/patient IDs. Unowned rows fail closed.
    return select(BloodDonor.id).join(User, User.id == BloodDonor.created_by).where(User.facility_id == facility_id)


def _shown_group(code: str) -> str:
    """The stored "a_pos" as people read it: "A+"."""
    letters, _, rh = code.partition("_")
    return letters.upper() + ("+" if rh == "pos" else "-")


async def _refuse_known_bag(db: AsyncSession, facility_id: uuid.UUID, bag_number: str) -> None:
    """Say which bag number is taken, but only for the hospital's own stock.

    A number used elsewhere still fails on the unique column with the general
    conflict message, so this can't be used to look into another hospital.
    """
    bag = bag_number.strip()
    known = await db.scalar(
        select(BloodUnit.id).where(BloodUnit.bag_number == bag, BloodUnit.donor_id.in_(donor_scope(facility_id)))
    )
    if known is not None:
        raise HTTPException(409, {
            "code": "clinical_write_rejected",
            "message": f"Bag number {bag} is already in the stock list",
        })


def require_issuable(unit: BloodUnit, today: date, *, allow_reserved: bool = False) -> None:
    allowed_statuses = (
        {BloodUnitStatus.AVAILABLE.value, BloodUnitStatus.RESERVED.value}
        if allow_reserved
        else {BloodUnitStatus.AVAILABLE.value}
    )
    if unit.status not in allowed_statuses or unit.screening_status != "passed":
        raise ValueError("Blood unit is not available with passed screening")
    if unit.expiry_date < today:
        raise ValueError("Expired blood unit cannot be crossmatched or issued")


def _donor_deferral_days(sex: str | None) -> int:
    # NBTC India guidelines: 90 days for males/other, 120 days for females
    return 120 if (sex or "").strip().lower() == "female" else 90


def compute_donor_eligibility(
    weight_kg: float | None,
    hemoglobin_g_dl: float | None,
    last_donation_date: date | None,
    today: date,
    sex: str | None = None,
) -> tuple[bool, date | None]:
    next_date = None
    if last_donation_date:
        next_date = last_donation_date + timedelta(days=_donor_deferral_days(sex))

    # Standard donor criteria: weight >= 45kg, Hb >= 12.5 g/dL, donation interval >= 90/120 days
    is_weight_ok = weight_kg is not None and float(weight_kg) >= 45.0
    is_hb_ok = hemoglobin_g_dl is not None and float(hemoglobin_g_dl) >= 12.5
    is_interval_ok = next_date is None or today >= next_date

    is_eligible = is_weight_ok and is_hb_ok and is_interval_ok
    return is_eligible, next_date


def _group_or_raw(value: str) -> str:
    try:
        return normalise_blood_group(value) or value.strip()
    except ValueError:
        return value.strip()


async def list_donors(
    db: AsyncSession,
    facility_id: uuid.UUID,
    blood_group: str | None = None,
    is_eligible: bool | None = None,
) -> list[BloodDonor]:
    query = select(BloodDonor).where(BloodDonor.id.in_(donor_scope(facility_id))).order_by(BloodDonor.full_name)
    if blood_group:
        query = query.where(BloodDonor.blood_group == _group_or_raw(blood_group))
    if is_eligible is not None:
        query = query.where(BloodDonor.is_eligible == is_eligible)
    res = await db.execute(query)
    return list(res.scalars().all())


async def create_donor(
    db: AsyncSession,
    payload: BloodDonorCreate,
    user_id: uuid.UUID,
) -> BloodDonorOut:
    facility_id = await actor_facility(db, user_id)
    if payload.patient_id:
        await require_patient_scope(db, payload.patient_id, facility_id)
    today = await facility_today(db, facility_id)
    is_eligible, next_eligible = compute_donor_eligibility(
        payload.weight_kg,
        payload.hemoglobin_g_dl,
        payload.last_donation_date,
        today,
        sex=payload.sex,
    )

    donor = BloodDonor(
        id=uuid.uuid4(),
        patient_id=payload.patient_id,
        full_name=payload.full_name.strip(),
        sex=payload.sex,
        dob=payload.dob,
        age_years=payload.age_years,
        blood_group=payload.blood_group.strip(),
        mobile=payload.mobile,
        email=payload.email,
        address=payload.address,
        weight_kg=payload.weight_kg,
        hemoglobin_g_dl=payload.hemoglobin_g_dl,
        last_donation_date=payload.last_donation_date,
        next_eligible_date=next_eligible,
        is_eligible=is_eligible,
        remarks=payload.remarks,
        created_by=user_id,
    )
    db.add(donor)
    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_donor.created",
        resource_type="blood_donors",
        resource_id=donor.id,
        patient_id=donor.patient_id,
        new_value={
            "full_name": donor.full_name,
            "blood_group": donor.blood_group,
            "is_eligible": donor.is_eligible,
            "weight_kg": float(donor.weight_kg) if donor.weight_kg is not None else None,
            "hemoglobin_g_dl": float(donor.hemoglobin_g_dl) if donor.hemoglobin_g_dl is not None else None,
        },
    )
    await db.refresh(donor)
    return BloodDonorOut.model_validate(donor)


async def update_donor(
    db: AsyncSession,
    donor_id: uuid.UUID,
    payload: BloodDonorUpdate,
    user_id: uuid.UUID,
) -> BloodDonorOut:
    facility_id = await actor_facility(db, user_id)
    donor_res = await db.execute(
        select(BloodDonor)
        .where(BloodDonor.id == donor_id, BloodDonor.id.in_(donor_scope(facility_id)))
        .with_for_update()
    )
    donor = donor_res.scalar_one_or_none()
    if not donor:
        raise ValueError("Donor not found")

    old_value = {
        "weight_kg": float(donor.weight_kg) if donor.weight_kg is not None else None,
        "hemoglobin_g_dl": float(donor.hemoglobin_g_dl) if donor.hemoglobin_g_dl is not None else None,
        "is_eligible": donor.is_eligible,
        "remarks": donor.remarks,
        "last_donation_date": donor.last_donation_date.isoformat() if donor.last_donation_date else None,
    }

    for field in payload.model_fields_set:
        setattr(donor, field, getattr(payload, field))

    today = await facility_today(db, facility_id)
    is_eligible, next_eligible = compute_donor_eligibility(
        float(donor.weight_kg) if donor.weight_kg is not None else None,
        float(donor.hemoglobin_g_dl) if donor.hemoglobin_g_dl is not None else None,
        donor.last_donation_date,
        today,
        sex=donor.sex,
    )
    donor.is_eligible = is_eligible
    donor.next_eligible_date = next_eligible
    donor.updated_by = user_id

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_donor.updated",
        resource_type="blood_donors",
        resource_id=donor.id,
        patient_id=donor.patient_id,
        old_value=old_value,
        new_value={
            "weight_kg": float(donor.weight_kg) if donor.weight_kg is not None else None,
            "hemoglobin_g_dl": float(donor.hemoglobin_g_dl) if donor.hemoglobin_g_dl is not None else None,
            "is_eligible": donor.is_eligible,
            "remarks": donor.remarks,
            "last_donation_date": donor.last_donation_date.isoformat() if donor.last_donation_date else None,
        },
    )
    await db.refresh(donor)
    return BloodDonorOut.model_validate(donor)


async def list_units(
    db: AsyncSession,
    facility_id: uuid.UUID,
    status: str | None = None,
    blood_group: str | None = None,
    screening_status: str | None = None,
) -> list[BloodUnit]:
    query = select(BloodUnit).where(BloodUnit.donor_id.in_(donor_scope(facility_id))).order_by(BloodUnit.expiry_date.asc())
    if status:
        query = query.where(BloodUnit.status == status.strip())
    if blood_group:
        query = query.where(BloodUnit.blood_group == _group_or_raw(blood_group))
    if screening_status:
        query = query.where(BloodUnit.screening_status == screening_status.strip())
    res = await db.execute(query)
    return list(res.scalars().all())


async def create_unit(
    db: AsyncSession,
    payload: BloodUnitCreate,
    user_id: uuid.UUID,
) -> BloodUnitOut:
    facility_id = await actor_facility(db, user_id)
    donor_res = await db.execute(
        select(BloodDonor)
        .where(BloodDonor.id == payload.donor_id, BloodDonor.id.in_(donor_scope(facility_id)))
        .with_for_update()
    )
    donor = donor_res.scalar_one_or_none()
    if not donor:
        raise ValueError("Donor not found")
    if not donor.is_eligible:
        raise ValueError("Donor has not passed eligibility screening")
    today = await facility_today(db, facility_id)
    if payload.expiry_date < today:
        raise ValueError("Cannot add an expired blood unit")
    if payload.blood_group != donor.blood_group:
        raise ValueError("Blood group must match the donor record")

    await _refuse_known_bag(db, facility_id, payload.bag_number)

    unit_status = (
        BloodUnitStatus.AVAILABLE.value
        if payload.screening_status == "passed"
        else BloodUnitStatus.QUARANTINED.value
    )
    unit = BloodUnit(
        id=uuid.uuid4(),
        donor_id=donor.id,
        bag_number=payload.bag_number.strip(),
        blood_group=payload.blood_group.strip(),
        volume_ml=payload.volume_ml,
        collected_at=datetime.now(timezone.utc),
        expiry_date=payload.expiry_date,
        screening_status=payload.screening_status,
        status=unit_status,
        component_type=payload.component_type,
        screening_details=payload.screening_details,
        discard_reason=payload.discard_reason,
    )
    db.add(unit)

    # Update donor deferral state per NBTC (90d male / 120d female)
    donor.last_donation_date = today
    donor.next_eligible_date = today + timedelta(days=_donor_deferral_days(donor.sex))
    donor.is_eligible = False
    donor.updated_by = user_id

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_unit.created",
        resource_type="blood_units",
        resource_id=unit.id,
        patient_id=donor.patient_id,
        new_value={
            "bag_number": unit.bag_number,
            "donor_id": str(donor.id),
            "blood_group": unit.blood_group,
            "component_type": unit.component_type,
            "volume_ml": unit.volume_ml,
            "screening_status": unit.screening_status,
            "status": unit.status,
            "expiry_date": unit.expiry_date.isoformat(),
        },
    )
    await db.refresh(unit)
    return BloodUnitOut.model_validate(unit)


async def update_unit(
    db: AsyncSession,
    unit_id: uuid.UUID,
    payload: BloodUnitUpdate,
    user_id: uuid.UUID,
) -> BloodUnitOut:
    facility_id = await actor_facility(db, user_id)
    unit_res = await db.execute(
        select(BloodUnit)
        .where(BloodUnit.id == unit_id, BloodUnit.donor_id.in_(donor_scope(facility_id)))
        .with_for_update()
    )
    unit = unit_res.scalar_one_or_none()
    if not unit:
        raise ValueError("Blood unit not found")
    if unit.status == BloodUnitStatus.ISSUED.value:
        raise ValueError("Cannot modify an already issued blood unit")

    today = await facility_today(db, facility_id)
    old_value = {
        "screening_status": unit.screening_status,
        "screening_details": unit.screening_details,
        "status": unit.status,
        "discard_reason": unit.discard_reason,
    }

    if "screening_details" in payload.model_fields_set:
        unit.screening_details = payload.screening_details
    if "expiry_date" in payload.model_fields_set and payload.expiry_date is not None:
        unit.expiry_date = payload.expiry_date
    if "discard_reason" in payload.model_fields_set:
        unit.discard_reason = payload.discard_reason

    if payload.screening_status is not None:
        unit.screening_status = payload.screening_status
        if payload.screening_status == "passed" and unit.status == BloodUnitStatus.QUARANTINED.value:
            unit.status = (
                BloodUnitStatus.EXPIRED.value
                if unit.expiry_date < today
                else BloodUnitStatus.AVAILABLE.value
            )
        elif payload.screening_status == "failed":
            unit.status = BloodUnitStatus.DISCARDED.value
            if not unit.discard_reason:
                unit.discard_reason = "Failed TTI screening"
        elif payload.screening_status == "pending" and unit.status == BloodUnitStatus.AVAILABLE.value:
            unit.status = BloodUnitStatus.QUARANTINED.value

    if payload.status is not None:
        if payload.status == BloodUnitStatus.AVAILABLE.value:
            if unit.screening_status != "passed":
                raise ValueError("Unit cannot be released to available before TTI screening passes")
            if unit.expiry_date < today:
                raise ValueError("Expired unit cannot be marked available")
        if payload.status == BloodUnitStatus.DISCARDED.value and not (unit.discard_reason or "").strip():
            raise ValueError("A discard reason is required when discarding a blood unit")
        unit.status = payload.status

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_unit.updated",
        resource_type="blood_units",
        resource_id=unit.id,
        old_value=old_value,
        new_value={
            "screening_status": unit.screening_status,
            "screening_details": unit.screening_details,
            "status": unit.status,
            "discard_reason": unit.discard_reason,
        },
        reason=unit.discard_reason,
    )
    await db.refresh(unit)
    return BloodUnitOut.model_validate(unit)


async def split_unit_components(
    db: AsyncSession,
    unit_id: uuid.UUID,
    payload: BloodComponentSplitRequest,
    user_id: uuid.UUID,
) -> list[BloodUnitOut]:
    facility_id = await actor_facility(db, user_id)
    unit_res = await db.execute(
        select(BloodUnit)
        .where(BloodUnit.id == unit_id, BloodUnit.donor_id.in_(donor_scope(facility_id)))
        .with_for_update()
    )
    parent = unit_res.scalar_one_or_none()
    if not parent:
        raise ValueError("Blood unit not found")
    if parent.component_type != BloodComponentType.WHOLE_BLOOD.value:
        raise ValueError("Only whole blood units can be separated into components")
    if parent.status not in (BloodUnitStatus.AVAILABLE.value, BloodUnitStatus.QUARANTINED.value):
        raise ValueError(f"Cannot split unit in status '{parent.status}'")

    today = await facility_today(db, facility_id)
    created_units: list[BloodUnit] = []
    for item in payload.components:
        if item.expiry_date < today:
            raise ValueError(f"Component {item.bag_number} expiry date cannot be in the past")
        await _refuse_known_bag(db, facility_id, item.bag_number)
        child = BloodUnit(
            id=uuid.uuid4(),
            donor_id=parent.donor_id,
            parent_unit_id=parent.id,
            bag_number=item.bag_number.strip(),
            blood_group=parent.blood_group,
            volume_ml=item.volume_ml,
            collected_at=parent.collected_at,
            expiry_date=item.expiry_date,
            screening_status=parent.screening_status,
            screening_details=parent.screening_details,
            status=parent.status,
            component_type=item.component_type,
        )
        db.add(child)
        created_units.append(child)

    parent.status = BloodUnitStatus.DISCARDED.value
    parent.discard_reason = (
        f"Separated into {len(created_units)} component(s): "
        + ", ".join(c.component_type for c in created_units)
    )

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_unit.split",
        resource_type="blood_units",
        resource_id=parent.id,
        new_value={
            "parent_bag": parent.bag_number,
            "components": [
                {"id": str(c.id), "bag_number": c.bag_number, "component_type": c.component_type, "volume_ml": c.volume_ml}
                for c in created_units
            ],
        },
        reason=parent.discard_reason,
    )
    for child in created_units:
        await db.refresh(child)
    return [BloodUnitOut.model_validate(c) for c in created_units]


async def list_crossmatches(
    db: AsyncSession,
    facility_id: uuid.UUID,
    patient_id: uuid.UUID | None = None,
    unit_id: uuid.UUID | None = None,
    pending_issue_only: bool = False,
) -> list[BloodCrossmatchOut]:
    query = (
        select(
            BloodCrossmatch,
            Patient.full_name,
            Patient.uhid,
            BloodUnit.bag_number,
            BloodUnit.blood_group,
            BloodUnit.component_type,
            BloodUnit.status,
        )
        .join(BloodUnit, BloodUnit.id == BloodCrossmatch.unit_id)
        .join(Patient, Patient.id == BloodCrossmatch.patient_id)
        .where(
            BloodUnit.donor_id.in_(donor_scope(facility_id)),
            Patient.facility_id == facility_id,
        )
        .order_by(BloodCrossmatch.crossmatched_at.desc())
    )
    if patient_id is not None:
        query = query.where(BloodCrossmatch.patient_id == patient_id)
    if unit_id is not None:
        query = query.where(BloodCrossmatch.unit_id == unit_id)
    if pending_issue_only:
        query = query.where(
            BloodCrossmatch.issued_at.is_(None),
            BloodCrossmatch.compatibility_result == "compatible",
        )
    rows = (await db.execute(query)).all()
    out: list[BloodCrossmatchOut] = []
    for xm, p_name, p_uhid, bag_num, bg, comp_type, u_status in rows:
        item = BloodCrossmatchOut.model_validate(xm)
        item.patient_name = p_name
        item.patient_uhid = p_uhid
        item.bag_number = bag_num
        item.blood_group = bg
        item.component_type = comp_type
        item.unit_status = u_status
        out.append(item)
    return out


async def _resolve_recipient_blood_group(
    db: AsyncSession,
    patient_id: uuid.UUID,
    facility_id: uuid.UUID,
    explicit_blood_group: str | None,
) -> str | None:
    if explicit_blood_group:
        return normalise_blood_group(explicit_blood_group)
    patient = (
        await db.execute(select(Patient).where(Patient.id == patient_id, Patient.facility_id == facility_id))
    ).scalar_one_or_none()
    if patient is not None:
        pat_bg = getattr(patient, "blood_group", None)
        if pat_bg:
            try:
                return normalise_blood_group(pat_bg)
            except ValueError:
                pass
    donor_bg = (
        await db.execute(
            select(BloodDonor.blood_group)
            .where(
                BloodDonor.patient_id == patient_id,
                BloodDonor.id.in_(donor_scope(facility_id)),
            )
            .order_by(BloodDonor.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if donor_bg:
        try:
            return normalise_blood_group(donor_bg)
        except ValueError:
            pass
    return None


async def create_crossmatch(
    db: AsyncSession,
    payload: BloodCrossmatchCreate,
    user_id: uuid.UUID,
) -> BloodCrossmatchOut:
    facility_id = await actor_facility(db, user_id)
    await require_patient_scope(db, payload.patient_id, facility_id)

    unit_res = await db.execute(
        select(BloodUnit)
        .where(BloodUnit.id == payload.unit_id, BloodUnit.donor_id.in_(donor_scope(facility_id)))
        .with_for_update()
    )
    unit = unit_res.scalar_one_or_none()
    if not unit:
        raise ValueError(f"Blood unit {payload.unit_id} not found")
    require_issuable(unit, await facility_today(db, facility_id))

    recipient_bg = await _resolve_recipient_blood_group(
        db, payload.patient_id, facility_id, payload.recipient_blood_group
    )
    if recipient_bg and payload.compatibility_result == "compatible":
        if not is_abo_rh_compatible(unit.blood_group, recipient_bg, unit.component_type):
            raise ValueError(
                f"{_shown_group(unit.blood_group)} {unit.component_type.replace('_', ' ')} is not compatible "
                f"with a recipient of group {_shown_group(recipient_bg)}. Mark it incompatible."
            )

    xm = BloodCrossmatch(
        id=uuid.uuid4(),
        request_id=payload.request_id,
        patient_id=payload.patient_id,
        unit_id=payload.unit_id,
        compatibility_result=payload.compatibility_result,
        crossmatched_by=user_id,
        crossmatched_at=datetime.now(timezone.utc),
        notes=payload.notes,
    )
    db.add(xm)

    # Reserve compatible units so they cannot be double-crossmatched before issue
    if payload.compatibility_result == "compatible" and not payload.issue_directly:
        unit.status = BloodUnitStatus.RESERVED.value

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_crossmatch.created",
        resource_type="blood_crossmatches",
        resource_id=xm.id,
        patient_id=payload.patient_id,
        new_value={
            "unit_id": str(unit.id),
            "bag_number": unit.bag_number,
            "compatibility_result": xm.compatibility_result,
            "recipient_blood_group": recipient_bg,
            "unit_status": unit.status,
        },
    )
    await db.refresh(xm)
    out = BloodCrossmatchOut.model_validate(xm)
    out.bag_number = unit.bag_number
    out.blood_group = unit.blood_group
    out.component_type = unit.component_type
    out.unit_status = unit.status
    return out


async def issue_blood(
    db: AsyncSession,
    payload: BloodIssueRequest,
    user_id: uuid.UUID,
) -> BloodCrossmatchOut:
    facility_id = await actor_facility(db, user_id)
    xm_res = await db.execute(
        select(BloodCrossmatch)
        .join(BloodUnit, BloodUnit.id == BloodCrossmatch.unit_id)
        .where(
            BloodCrossmatch.id == payload.crossmatch_id,
            BloodUnit.donor_id.in_(donor_scope(facility_id)),
        )
        .with_for_update(of=BloodCrossmatch)
    )
    xm = xm_res.scalar_one_or_none()
    if not xm:
        raise ValueError("Crossmatch record not found")
    await require_patient_scope(db, xm.patient_id, facility_id)
    if xm.issued_at is not None:
        raise ValueError("Unit has already been issued for this crossmatch")
    if xm.compatibility_result != "compatible":
        raise ValueError(f"Cannot issue incompatible blood unit (result: {xm.compatibility_result})")

    unit_res = await db.execute(
        select(BloodUnit)
        .where(BloodUnit.id == xm.unit_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    unit = unit_res.scalar_one_or_none()
    if not unit or unit.status == BloodUnitStatus.ISSUED.value:
        raise ValueError("Blood unit is no longer available for issue")
    if unit.status == BloodUnitStatus.RESERVED.value:
        holder_id = (
            await db.execute(
                select(BloodCrossmatch.id)
                .where(
                    BloodCrossmatch.unit_id == unit.id,
                    BloodCrossmatch.compatibility_result == "compatible",
                    BloodCrossmatch.issued_at.is_(None),
                )
                .order_by(BloodCrossmatch.crossmatched_at.desc(), BloodCrossmatch.id.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if holder_id is not None and holder_id != xm.id:
            raise ValueError("Blood unit is reserved for another crossmatch")
    require_issuable(unit, await facility_today(db, facility_id), allow_reserved=True)

    old_status = unit.status
    unit.status = BloodUnitStatus.ISSUED.value
    unit.issued_to_patient_id = xm.patient_id
    xm.issued_at = datetime.now(timezone.utc)
    if payload.adverse_reactions:
        xm.adverse_reactions = payload.adverse_reactions
    if payload.notes:
        xm.notes = (xm.notes or "") + ("\n" + payload.notes if xm.notes else payload.notes)

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_unit.issued",
        resource_type="blood_crossmatches",
        resource_id=xm.id,
        patient_id=xm.patient_id,
        old_value={"unit_status": old_status},
        new_value={
            "unit_id": str(unit.id),
            "bag_number": unit.bag_number,
            "unit_status": unit.status,
            "issued_at": xm.issued_at.isoformat(),
        },
        reason=payload.notes,
    )
    await db.refresh(xm)
    out = BloodCrossmatchOut.model_validate(xm)
    out.bag_number = unit.bag_number
    out.blood_group = unit.blood_group
    out.component_type = unit.component_type
    out.unit_status = unit.status
    return out


async def record_transfusion_reaction(
    db: AsyncSession,
    crossmatch_id: uuid.UUID,
    payload: BloodReactionRequest,
    user_id: uuid.UUID,
) -> BloodCrossmatchOut:
    facility_id = await actor_facility(db, user_id)
    xm_res = await db.execute(
        select(BloodCrossmatch)
        .join(BloodUnit, BloodUnit.id == BloodCrossmatch.unit_id)
        .where(
            BloodCrossmatch.id == crossmatch_id,
            BloodUnit.donor_id.in_(donor_scope(facility_id)),
        )
        .with_for_update(of=BloodCrossmatch)
    )
    xm = xm_res.scalar_one_or_none()
    if not xm:
        raise ValueError("Crossmatch record not found")
    await require_patient_scope(db, xm.patient_id, facility_id)
    if xm.issued_at is None:
        raise ValueError("Cannot log a transfusion reaction for an unissued blood unit")

    old_reactions = xm.adverse_reactions
    prefix = f"[{payload.severity.upper()}] " if payload.severity else ""
    entry = f"{prefix}{payload.adverse_reactions.strip()}"
    xm.adverse_reactions = f"{xm.adverse_reactions}\n{entry}" if xm.adverse_reactions else entry
    if payload.notes and payload.notes.strip():
        xm.notes = (xm.notes or "") + ("\n" + payload.notes.strip() if xm.notes else payload.notes.strip())

    await db.flush()
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="blood_transfusion.reaction_recorded",
        resource_type="blood_crossmatches",
        resource_id=xm.id,
        patient_id=xm.patient_id,
        old_value={"adverse_reactions": old_reactions},
        new_value={"adverse_reactions": xm.adverse_reactions, "severity": payload.severity},
        reason=payload.adverse_reactions.strip(),
    )
    await db.refresh(xm)
    return BloodCrossmatchOut.model_validate(xm)
