"""Stopping a medicine that is already prescribed.

The hospital owner's rule (30 Dec 2026): only the doctor who prescribed it, or
a consultant or head of department covering the patient's ward, may stop it,
and always with a reason. Doses already given stay on the chart. No further
dose can be recorded and the pharmacy hands out no more of it.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Admission, Bed, Ward
from app.audit.service import write_audit_log
from app.auth.deps import DbUser
from app.common.enums import AdmissionStatus, PrescriptionItemStatus
from app.opd.models import Encounter
from app.orders.models import Prescription, PrescriptionItem
from app.users.models import User
from app.users.standing import designation_of, is_consultant

#: Nothing more is given or handed out on a line in one of these.
ENDED = (PrescriptionItemStatus.CANCELLED.value, PrescriptionItemStatus.STOPPED.value)


async def stoppable_prescriptions(
    db: AsyncSession, user: DbUser, prescription_ids: Iterable[uuid.UUID]
) -> set[uuid.UUID]:
    """Those of `prescription_ids` whose medicines this person may stop."""
    ids = set(prescription_ids)
    if not ids or not {"doctor", "hod"} & set(user.roles):
        return set()
    covers_ward = user.department_id is not None and (
        "hod" in user.roles or is_consultant(user.roles, await designation_of(db, user.id))
    )
    rows = (
        await db.execute(
            select(Prescription.id, Prescription.created_by, Ward.department_id, Bed.department_id)
            .join(Encounter, Encounter.id == Prescription.encounter_id)
            .outerjoin(
                Admission,
                (Admission.visit_id == Encounter.visit_id) & (Admission.status == AdmissionStatus.ADMITTED.value),
            )
            .outerjoin(Ward, Ward.id == Admission.ward_id)
            .outerjoin(Bed, Bed.id == Admission.bed_id)
            .where(Prescription.id.in_(ids), Prescription.facility_id == user.facility_id)
        )
    ).all()
    return {
        prescription_id
        for prescription_id, prescriber, ward_department, bed_department in rows
        if ("doctor" in user.roles and prescriber == user.id)
        or (covers_ward and user.department_id in (ward_department, bed_department))
    }


async def stopper_names(db: AsyncSession, items: Iterable[PrescriptionItem]) -> dict[uuid.UUID, str]:
    ids = {item.stopped_by for item in items if item.stopped_by is not None}
    if not ids:
        return {}
    return dict((await db.execute(select(User.id, User.full_name).where(User.id.in_(ids)))).all())


async def stop_medicine(
    db: AsyncSession, *, item_id: uuid.UUID, user: DbUser, reason: str
) -> tuple[Prescription, PrescriptionItem]:
    found = (
        await db.execute(
            select(Prescription)
            .join(PrescriptionItem, PrescriptionItem.prescription_id == Prescription.id)
            .where(PrescriptionItem.id == item_id, Prescription.facility_id == user.facility_id)
            # The same lock a dispense takes first, so the pharmacy can't hand
            # out the medicine while it is being stopped, or the other way round.
            .with_for_update(of=Prescription)
        )
    ).scalar_one_or_none()
    if found is None:
        raise HTTPException(404, {"code": "medicine_not_found", "message": "Prescribed medicine not found"})
    if found.id not in await stoppable_prescriptions(db, user, [found.id]):
        raise HTTPException(403, {
            "code": "not_yours_to_stop",
            "message": "Only the doctor who prescribed this medicine, or a consultant or head of department "
                       "of the patient's ward, can stop it.",
        })
    # And the lock that recording a dose takes.
    item = (
        await db.execute(
            select(PrescriptionItem).where(PrescriptionItem.id == item_id)
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalar_one()
    if item.status in ENDED:
        raise HTTPException(409, {
            "code": "medicine_already_stopped", "message": "This medicine is already stopped.",
        })

    before = item.status
    item.status = PrescriptionItemStatus.STOPPED.value
    item.stopped_at = datetime.now(UTC)
    item.stopped_by = user.id
    item.stop_reason = reason
    await db.flush()
    await _close_at_pharmacy(db, found.id, item, user.id)
    encounter = await db.get(Encounter, found.encounter_id)
    await write_audit_log(
        db, facility_id=user.facility_id, action="update", resource_type="prescription_items",
        resource_id=item.id, user_id=user.id, patient_id=found.patient_id,
        visit_id=encounter.visit_id if encounter else None,
        old_value={"status": before},
        new_value={"status": item.status, "medicine": item.medicine_name}, reason=reason,
    )
    return found, item


async def _close_at_pharmacy(
    db: AsyncSession, prescription_id: uuid.UUID, item: PrescriptionItem, stopped_by: uuid.UUID
) -> None:
    """A substitute still waiting for a doctor's answer is refused with the medicine."""
    from app.pharmacy.models import PharmacyDispense, PharmacyDispenseItem
    from app.pharmacy.service import _recompute_dispense_status

    await db.execute(
        update(PharmacyDispenseItem)
        .where(PharmacyDispenseItem.prescription_item_id == item.id,
               PharmacyDispenseItem.approval_status == "pending")
        .values(approval_status="rejected", approved_by=stopped_by, approved_at=item.stopped_at,
                rejection_reason=f"Medicine stopped: {item.stop_reason}")
        .execution_options(synchronize_session=False)
    )
    current = await db.scalar(
        select(PharmacyDispense.id).where(
            PharmacyDispense.prescription_id == prescription_id, PharmacyDispense.is_current.is_(True))
    )
    if current is not None:
        await _recompute_dispense_status(db, str(current))
