"""First-dispense limit, controlled-drug witness and return totals, on PostgreSQL."""

from __future__ import annotations

import asyncio
import uuid
from decimal import Decimal

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.common.idempotency import hash_request_body
from app.pharmacy.schemas import (
    DispenseCreate,
    DispenseItemCreate,
    IndentApprovalRequest,
    PharmacyReturnCreate,
)
from app.pharmacy.service import (
    create_dispense,
    create_pharmacy_return,
    issue_indent,
    list_dispenses_for_prescription,
)


async def _prescribe(db, seed, *, dosage="1 tab", frequency="BD", days=5):
    await db.execute(
        text(
            "UPDATE prescription_items SET dosage = :dosage, frequency = :frequency, "
            "duration_days = :days WHERE id = :id"
        ),
        {"dosage": dosage, "frequency": frequency, "days": days, "id": seed["prescription_item_id"]},
    )


async def _control(db, item_id):
    await db.execute(
        text("UPDATE inventory_items SET is_controlled_drug = true WHERE id = :id"), {"id": item_id}
    )


async def _dispense(db, seed, quantity, *, item=None, **body):
    return await create_dispense(
        db,
        DispenseCreate(
            prescription_id=seed["prescription_id"],
            items=[
                DispenseItemCreate(
                    prescription_item_id=seed["prescription_item_id"],
                    quantity_dispensed=Decimal(quantity),
                    **(item or {}),
                )
            ],
            **body,
        ),
        current_user_id=seed["pharmacist_id"],
        facility_id=seed["facility_id"],
    )


async def _refused(call, code):
    with pytest.raises(HTTPException) as refused:
        await call
    assert refused.value.status_code == 422
    assert refused.value.detail["code"] == code
    return refused.value.detail


@pytest.mark.asyncio
async def test_a_first_dispense_cannot_exceed_the_course_without_a_reason(db_session, pharmacy_seed):
    await _prescribe(db_session, pharmacy_seed)
    detail = await _refused(_dispense(db_session, pharmacy_seed, "11"), "exceeds_course")
    assert (detail["course"], detail["requested"]) == ("10", "11")
    with pytest.raises(ValueError, match="real words"):
        await _dispense(db_session, pharmacy_seed, "11", item={"quantity_override_reason": "ok"})

    history = await list_dispenses_for_prescription(
        db_session,
        prescription_id=pharmacy_seed["prescription_id"],
        facility_id=pharmacy_seed["facility_id"],
    )
    assert history.course_by_item == {str(pharmacy_seed["prescription_item_id"]): Decimal(10)}
    assert history.dispenses == []

    given = await _dispense(db_session, pharmacy_seed, "10")
    assert given.status == "dispensed"


@pytest.mark.asyncio
async def test_the_rest_of_a_course_stays_open_when_asked(db_session, pharmacy_seed):
    """100 of 400 capsules closed the prescription, so the other 300 could never be given (29 Dec 2026)."""
    await _prescribe(db_session, pharmacy_seed)
    part = await _dispense(db_session, pharmacy_seed, "4", allow_partial=True)
    assert part.status == "partially_dispensed"
    assert (part.items[0].quantity_prescribed, part.items[0].quantity_dispensed) == (Decimal(10), Decimal(4))

    await _refused(_dispense(db_session, pharmacy_seed, "7"), "over_dispense")
    rest = await _dispense(db_session, pharmacy_seed, "6")
    assert rest.status == "dispensed"


@pytest.mark.asyncio
async def test_a_reason_for_more_than_the_course_is_kept_in_the_audit_trail(db_session, pharmacy_seed):
    await _prescribe(db_session, pharmacy_seed)
    reason = "Sealed strip of fifteen"
    given = await _dispense(
        db_session, pharmacy_seed, "15", item={"quantity_override_reason": reason}
    )
    audit = (
        await db_session.execute(
            text("SELECT new_value FROM audit_logs WHERE resource_id = :id"), {"id": given.id}
        )
    ).scalar_one()
    assert audit["overrides"][0]["quantity_override_reason"] == reason


@pytest.mark.asyncio
async def test_a_controlled_drug_never_exceeds_the_course(db_session, inventory_seed):
    await _prescribe(db_session, inventory_seed)
    await _control(db_session, inventory_seed["medicine_id"])
    await _refused(
        _dispense(
            db_session, inventory_seed, "11",
            item={"quantity_override_reason": "Sealed strip of fifteen"},
            controlled_drug_verified=True,
            controlled_drug_witness_id=inventory_seed["second_pharmacist_id"],
        ),
        "controlled_exceeds_course",
    )


@pytest.mark.asyncio
async def test_a_controlled_drug_needs_a_second_person(db_session, inventory_seed):
    seed = inventory_seed
    await _control(db_session, seed["medicine_id"])
    witness = seed["second_pharmacist_id"]

    await _refused(
        _dispense(db_session, seed, "1", controlled_drug_witness_id=witness),
        "controlled_verification_required",
    )
    for unacceptable in (None, seed["pharmacist_id"], uuid.uuid4()):
        await _refused(
            _dispense(
                db_session, seed, "1",
                controlled_drug_verified=True, controlled_drug_witness_id=unacceptable,
            ),
            "controlled_witness_required",
        )
    await db_session.execute(
        text("UPDATE users SET is_active = false WHERE id = :id"), {"id": seed["hod_id"]}
    )
    await _refused(
        _dispense(
            db_session, seed, "1",
            controlled_drug_verified=True, controlled_drug_witness_id=seed["hod_id"],
        ),
        "controlled_witness_required",
    )

    given = await _dispense(
        db_session, seed, "1", controlled_drug_verified=True, controlled_drug_witness_id=witness
    )
    audit = (
        await db_session.execute(
            text("SELECT new_value FROM audit_logs WHERE resource_id = :id"), {"id": given.id}
        )
    ).scalar_one()
    assert audit["controlled_drug_witness_id"] == str(witness)
    assert audit["controlled_drug_witness"] == "Second Pharmacist"
    told = (
        await db_session.execute(
            text(
                "SELECT payload->>'recipient_user_id' FROM notification_history "
                "WHERE event_type = 'controlled_drug_witness' AND facility_id = :id"
            ),
            {"id": seed["facility_id"]},
        )
    ).scalars().all()
    assert told == [str(witness)]


@pytest.mark.asyncio
async def test_a_witness_is_clinical_or_pharmacy_staff(db_session, inventory_seed, monkeypatch):
    """A patient's or an auditor's login could be named as the witness (29 Dec 2026)."""
    async def nobody():
        return frozenset()

    monkeypatch.setattr("app.users.directory.controlled_drug_witness_subs", nobody)
    await _prescribe(db_session, inventory_seed)
    await _control(db_session, inventory_seed["medicine_id"])
    await _refused(
        _dispense(
            db_session, inventory_seed, "2", controlled_drug_verified=True,
            controlled_drug_witness_id=inventory_seed["second_pharmacist_id"],
        ),
        "controlled_witness_required",
    )


@pytest.mark.asyncio
async def test_a_controlled_substitute_needs_a_second_person(db_session, pharmacy_seed):
    await _control(db_session, pharmacy_seed["substitute_medicine_id"])
    await _refused(
        _dispense(
            db_session, pharmacy_seed, "1",
            item={
                "substitute_item_id": pharmacy_seed["substitute_medicine_id"],
                "substitute_reason": "Prescribed medicine is out of stock",
            },
        ),
        "controlled_verification_required",
    )


def _return(seed, quantity, dispense_id=None):
    return PharmacyReturnCreate(
        patient_id=seed["patient_id"],
        dispense_id=dispense_id,
        item_id=seed["medicine_id"],
        batch_id=seed["late_batch_id"],
        quantity=Decimal(quantity),
        return_reason="Course stopped",
        disposition="quarantine",
    )


@pytest.mark.asyncio
async def test_returns_sent_together_cannot_exceed_what_was_dispensed(
    engine, db_session, pharmacy_seed
):
    given = await _dispense(db_session, pharmacy_seed, "20")
    await db_session.commit()
    sessions = async_sessionmaker(engine, expire_on_commit=False)

    async def give_back(index):
        async with sessions() as db:
            try:
                await create_pharmacy_return(
                    db,
                    facility_id=pharmacy_seed["facility_id"],
                    user_id=pharmacy_seed["pharmacist_id"],
                    # Half name the dispense and half do not. Both count.
                    payload=_return(pharmacy_seed, "8", given.id if index % 2 else None),
                )
            except HTTPException as refused:
                return refused.detail["code"]
            # Hold the transaction open so the others really are waiting.
            await asyncio.sleep(0.05)
            await db.commit()
            return "accepted"

    try:
        outcomes = await asyncio.gather(*(give_back(index) for index in range(6)))
    finally:
        # The formulary is shared by every facility, and this row is committed.
        await db_session.execute(
            text("UPDATE inventory_items SET is_active = false WHERE id IN (:a, :b)"),
            {"a": pharmacy_seed["medicine_id"], "b": pharmacy_seed["substitute_medicine_id"]},
        )
        await db_session.commit()
    assert sorted(outcomes) == ["accepted"] * 2 + ["return_exceeds_dispensed"] * 4


@pytest.mark.asyncio
async def test_an_indent_is_supplied_by_a_store_not_by_a_ward(db_session, inventory_seed):
    seed = inventory_seed
    ward_id, ward_batch_id, indent_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await db_session.execute(
        text(
            "INSERT INTO stock_locations (id, name, location_type, facility_id, department_id) "
            "VALUES (:id, 'Ward shelf', 'ward', :facility, :department)"
        ),
        {"id": ward_id, "facility": seed["facility_id"], "department": seed["other_department_id"]},
    )
    # Expires first, so FEFO alone would choose it.
    await db_session.execute(
        text(
            "INSERT INTO inventory_batches (id, item_id, batch_number, expiry_date, quantity, "
            "stock_location_id) VALUES (:id, :item, 'WARD-1', current_date + 3, 50, :ward)"
        ),
        {"id": ward_batch_id, "item": seed["medicine_id"], "ward": ward_id},
    )
    await db_session.execute(
        text(
            "INSERT INTO indents (id, facility_id, department_id, status, created_by, approved_by) "
            "VALUES (:id, :facility, :department, 'approved', :creator, :hod)"
        ),
        {
            "id": indent_id, "facility": seed["facility_id"], "department": seed["department_id"], "creator": seed["pharmacist_id"], "hod": seed["hod_id"],
        },
    )
    await db_session.execute(
        text(
            "INSERT INTO indent_items (id, indent_id, item_id, quantity_requested) "
            "VALUES (:id, :indent, :item, 5)"
        ),
        {"id": uuid.uuid4(), "indent": indent_id, "item": seed["medicine_id"]},
    )
    issued = await issue_indent(
        db_session, indent_id, current_user_id=seed["pharmacist_id"], facility_id=seed["facility_id"]
    )
    assert issued.status == "issued"
    on_the_ward = (
        await db_session.execute(
            text("SELECT quantity FROM inventory_batches WHERE id = :id"), {"id": ward_batch_id}
        )
    ).scalar_one()
    assert on_the_ward == 50


def test_a_reused_key_does_not_approve_a_different_record():
    body = IndentApprovalRequest(approve=True)
    first, second = uuid.uuid4(), uuid.uuid4()
    assert hash_request_body(body, first) == hash_request_body(body, first)
    assert hash_request_body(body, first) != hash_request_body(body, second)


async def _stop(db, seed):
    await db.execute(
        text(
            "UPDATE prescription_items SET status = 'stopped', stopped_at = now(), stopped_by = :by, "
            "stop_reason = 'Rash' WHERE id = :id"
        ),
        {"id": seed["prescription_item_id"], "by": seed["pharmacist_id"]},
    )


@pytest.mark.asyncio
async def test_a_stopped_medicine_is_not_handed_out(db_session, pharmacy_seed):
    await _prescribe(db_session, pharmacy_seed)
    await _stop(db_session, pharmacy_seed)
    with pytest.raises(HTTPException) as refused:
        await _dispense(db_session, pharmacy_seed, "10")
    assert (refused.value.status_code, refused.value.detail["code"]) == (409, "medicine_stopped")


@pytest.mark.asyncio
async def test_nothing_more_is_owed_on_a_medicine_stopped_halfway(db_session, pharmacy_seed):
    from app.pharmacy.service import _recompute_dispense_status

    await _prescribe(db_session, pharmacy_seed)
    part = await _dispense(db_session, pharmacy_seed, "4", allow_partial=True)
    await _stop(db_session, pharmacy_seed)
    await _recompute_dispense_status(db_session, str(part.id))
    status = await db_session.scalar(
        text("SELECT status FROM pharmacy_dispenses WHERE id = :id"), {"id": part.id}
    )
    assert status == "dispensed"
