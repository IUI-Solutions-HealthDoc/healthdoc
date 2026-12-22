from __future__ import annotations

from decimal import Decimal

import pytest
from fastapi import HTTPException
from sqlalchemy import text

import app.pharmacy.service as pharmacy_service
from app.common.enums import DispenseStatus
from app.pharmacy.schemas import DispenseCreate, DispenseItemCreate, SubstitutionApprovalRequest
from app.pharmacy.service import (
    approve_substitution,
    create_dispense,
    get_pending_substitutions,
    get_prescription_queue,
    list_medicine_alternatives,
    search_medicines,
)


@pytest.mark.asyncio
async def test_queue_query_runs_against_postgres(db_session, pharmacy_seed):
    result = await get_prescription_queue(
        db_session,
        facility_id=pharmacy_seed["facility_id"],
        department_id=pharmacy_seed["department_id"],
        status=None,
        page=1,
        page_size=20,
    )
    assert result.total == 1
    assert result.items[0].prescription_id == pharmacy_seed["prescription_id"]


@pytest.mark.asyncio
async def test_search_query_runs_against_postgres_and_orders_fefo(db_session, pharmacy_seed):
    results = await search_medicines(
        db_session, q="paracetamol", facility_id=pharmacy_seed["facility_id"]
    )
    assert len(results) == 1
    assert [batch.batch_number for batch in results[0].batches] == ["EARLY", "LATE"]


@pytest.mark.asyncio
async def test_dispense_uses_ledger_trigger_and_writes_audit(db_session, pharmacy_seed):
    result = await create_dispense(
        db_session,
        DispenseCreate(
            prescription_id=pharmacy_seed["prescription_id"],
            items=[DispenseItemCreate(
                prescription_item_id=pharmacy_seed["prescription_item_id"],
                quantity_dispensed=Decimal("10"),
            )],
        ),
        current_user_id=pharmacy_seed["pharmacist_id"],
        facility_id=pharmacy_seed["facility_id"],
    )
    assert result.status == DispenseStatus.DISPENSED
    quantity = (await db_session.execute(text(
        "SELECT quantity FROM inventory_batches WHERE id = :id"
    ), {"id": pharmacy_seed["early_batch_id"]})).scalar_one()
    assert quantity == Decimal("0")
    ledger_count = (await db_session.execute(text(
        "SELECT count(*) FROM stock_ledger WHERE reference_id = :id"
    ), {"id": result.id})).scalar_one()
    assert ledger_count == 2
    audit_count = (await db_session.execute(text(
        "SELECT count(*) FROM audit_logs WHERE resource_id = :id"
    ), {"id": result.id})).scalar_one()
    assert audit_count == 1


@pytest.mark.asyncio
async def test_insufficient_stock_is_atomic(db_session, pharmacy_seed):
    async def _count(table: str) -> int:
        return (await db_session.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one()

    # Snapshot rather than assert zero. These were absolute counts, which held
    # only while nothing else in the fixture produced audit rows; most models
    # now opt into auto-auditing via __audit_resource_type__, so the seed alone
    # writes to audit_logs. Comparing before/after tests what this actually
    # cares about — that the failed dispense wrote nothing — and keeps working
    # however much the fixture grows.
    before = {t: await _count(t)
              for t in ("pharmacy_dispenses", "stock_ledger", "audit_logs")}

    with pytest.raises(HTTPException) as exc_info:
        await create_dispense(
            db_session,
            DispenseCreate(
                prescription_id=pharmacy_seed["prescription_id"],
                items=[DispenseItemCreate(
                    prescription_item_id=pharmacy_seed["prescription_item_id"],
                    quantity_dispensed=Decimal("100"),
                )],
            ),
            current_user_id=pharmacy_seed["pharmacist_id"],
            facility_id=pharmacy_seed["facility_id"],
        )
    assert exc_info.value.status_code == 422
    for table, count_before in before.items():
        assert await _count(table) == count_before, (
            f"{table} changed — the failed dispense was not atomic"
        )


@pytest.mark.asyncio
async def test_substitution_approval_debits_split_batches_and_recomputes_status(
    db_session, pharmacy_seed, monkeypatch
):
    async def suppress_unavailable_notification(*args, **kwargs):
        return None

    monkeypatch.setattr(
        pharmacy_service, "_notify_substitution_stakeholders", suppress_unavailable_notification
    )
    pending = await create_dispense(
        db_session,
        DispenseCreate(
            prescription_id=pharmacy_seed["prescription_id"],
            items=[DispenseItemCreate(
                prescription_item_id=pharmacy_seed["prescription_item_id"],
                quantity_dispensed=Decimal("10"),
                substitute_item_id=pharmacy_seed["substitute_medicine_id"],
                substitute_reason="Test substitution approval",
            )],
        ),
        current_user_id=pharmacy_seed["pharmacist_id"],
        facility_id=pharmacy_seed["facility_id"],
    )
    pending_item_id = (await db_session.execute(text(
        "SELECT id FROM pharmacy_dispense_items WHERE dispense_id = :id"
    ), {"id": pending.id})).scalar_one()

    approved = await approve_substitution(
        db_session,
        SubstitutionApprovalRequest(approved=True),
        item_row_id=pending_item_id,
        approving_user_id=pharmacy_seed["doctor_id"],
        facility_id=pharmacy_seed["facility_id"],
    )

    assert approved.quantity_dispensed == Decimal("10")
    assert len(approved.batches) == 2
    assert approved.batches[0].batch_id == pharmacy_seed["substitute_early_batch_id"]
    assert approved.batches[1].batch_id == pharmacy_seed["substitute_late_batch_id"]
    assert approved.approval_status == "approved"
    status = (await db_session.execute(text(
        "SELECT status FROM pharmacy_dispenses WHERE id = :id"
    ), {"id": pending.id})).scalar_one()
    assert status == DispenseStatus.DISPENSED
    ledger_count = (await db_session.execute(text(
        "SELECT count(*) FROM stock_ledger WHERE reference_id = :id"
    ), {"id": pending.id})).scalar_one()
    assert ledger_count == 2


@pytest.mark.asyncio
async def test_substitution_notification_is_persisted(db_session, pharmacy_seed):
    await create_dispense(
        db_session,
        DispenseCreate(
            prescription_id=pharmacy_seed["prescription_id"],
            items=[DispenseItemCreate(
                prescription_item_id=pharmacy_seed["prescription_item_id"],
                quantity_dispensed=Decimal("5"),
                substitute_item_id=pharmacy_seed["substitute_medicine_id"],
                substitute_reason="Test substitution",
            )],
        ),
        current_user_id=pharmacy_seed["pharmacist_id"],
        facility_id=pharmacy_seed["facility_id"],
    )
    notification_count = (await db_session.execute(text(
        "SELECT count(*) FROM notification_history WHERE event_type = 'pharmacy_substitution'"
    ))).scalar_one()
    assert notification_count == 1


@pytest.mark.asyncio
async def test_dispense_rejects_cross_facility_prescription(db_session, pharmacy_seed):
    with pytest.raises(HTTPException) as exc_info:
        await create_dispense(
            db_session,
            DispenseCreate(
                prescription_id=pharmacy_seed["prescription_id"],
                items=[DispenseItemCreate(
                    prescription_item_id=pharmacy_seed["prescription_item_id"],
                    quantity_dispensed=Decimal("1"),
                )],
            ),
            current_user_id=pharmacy_seed["pharmacist_id"],
            facility_id=pharmacy_seed["patient_id"],
        )
    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_dispense_rejects_batch_for_another_medicine(db_session, pharmacy_seed):
    with pytest.raises(HTTPException) as exc_info:
        await create_dispense(
            db_session,
            DispenseCreate(
                prescription_id=pharmacy_seed["prescription_id"],
                items=[DispenseItemCreate(
                    prescription_item_id=pharmacy_seed["prescription_item_id"],
                    quantity_dispensed=Decimal("1"),
                    batch_id=pharmacy_seed["substitute_early_batch_id"],
                )],
            ),
            current_user_id=pharmacy_seed["pharmacist_id"],
            facility_id=pharmacy_seed["facility_id"],
        )
    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_pending_substitutions_are_limited_to_ordering_doctor(
    db_session, pharmacy_seed, monkeypatch
):
    async def suppress_unavailable_notification(*args, **kwargs):
        return None

    monkeypatch.setattr(
        pharmacy_service, "_notify_substitution_stakeholders", suppress_unavailable_notification
    )
    pending = await create_dispense(
        db_session,
        DispenseCreate(
            prescription_id=pharmacy_seed["prescription_id"],
            items=[DispenseItemCreate(
                prescription_item_id=pharmacy_seed["prescription_item_id"],
                quantity_dispensed=Decimal("5"),
                substitute_item_id=pharmacy_seed["substitute_medicine_id"],
                substitute_reason="Equivalent medicine requested after stock review",
            )],
        ),
        current_user_id=pharmacy_seed["pharmacist_id"],
        facility_id=pharmacy_seed["facility_id"],
    )

    own = await get_pending_substitutions(
        db_session,
        facility_id=pharmacy_seed["facility_id"],
        doctor_user_id=pharmacy_seed["doctor_id"],
    )
    other = await get_pending_substitutions(
        db_session,
        facility_id=pharmacy_seed["facility_id"],
        doctor_user_id=pharmacy_seed["pharmacist_id"],
    )

    assert own.total == 1
    assert own.items[0].dispense_id == pending.id
    assert own.items[0].substitute_medicine_name == "Test Acetaminophen"
    assert other.total == 0


@pytest.mark.asyncio
async def test_search_medicines_exposes_reorder_level_and_in_stock_only_filter(
    db_session, inventory_seed
):
    import uuid
    from datetime import date, timedelta

    out_id = uuid.uuid4()
    expired_id = uuid.uuid4()
    await db_session.execute(
        text("""
            INSERT INTO inventory_items
                (id, name, generic_name, ingredient_code, strength, form, item_type, reorder_level)
            VALUES
                (:out_id, 'AmoxOut 500mg', 'Amoxicillin', 'J01CA04', '500mg', 'capsule', 'medicine', 50),
                (:exp_id, 'AmoxExpired 500mg', 'Amoxicillin', 'J01CA04', '500mg', 'capsule', 'medicine', 25)
        """),
        {"out_id": out_id, "exp_id": expired_id},
    )
    await db_session.execute(
        text("""
            INSERT INTO inventory_batches
                (id, item_id, batch_number, expiry_date, quantity, stock_location_id)
            VALUES
                (:b_id, :exp_id, 'EXP-OLD', :exp_date, 30, :loc_id)
        """),
        {
            "b_id": uuid.uuid4(),
            "exp_id": expired_id,
            "exp_date": date.today() - timedelta(days=2),
            "loc_id": inventory_seed["location_id"],
        },
    )
    await db_session.flush()

    all_amox = await search_medicines(
        db_session, q="Amox", facility_id=inventory_seed["facility_id"], in_stock_only=False
    )
    assert {r.item_id for r in all_amox} >= {out_id, expired_id}
    by_id = {r.item_id: r for r in all_amox}
    assert by_id[out_id].reorder_level == Decimal("50")
    assert by_id[out_id].total_available_quantity == Decimal("0")
    assert by_id[expired_id].total_available_quantity == Decimal("0")

    in_stock_amox = await search_medicines(
        db_session, q="Amox", facility_id=inventory_seed["facility_id"], in_stock_only=True
    )
    assert all(r.total_available_quantity > 0 for r in in_stock_amox)
    assert out_id not in {r.item_id for r in in_stock_amox}
    assert expired_id not in {r.item_id for r in in_stock_amox}

    # LIKE wildcard escaping: '%' should not match arbitrary medicines
    wildcard = await search_medicines(
        db_session, q="%", facility_id=inventory_seed["facility_id"]
    )
    assert wildcard == []


@pytest.mark.asyncio
async def test_list_medicine_alternatives_ranks_same_ingredient_then_same_class_in_stock_only(
    db_session, inventory_seed
):
    import uuid
    from datetime import date, timedelta

    src_id = uuid.uuid4()
    same_ing_same_form_id = uuid.uuid4()
    same_ing_other_form_id = uuid.uuid4()
    same_class_id = uuid.uuid4()
    same_ing_out_id = uuid.uuid4()
    unrelated_id = uuid.uuid4()
    other_facility_id = uuid.uuid4()
    other_loc_id = uuid.uuid4()
    other_fac_item_id = uuid.uuid4()

    await db_session.execute(
        text("""
            INSERT INTO facilities (id, code, name, state_code, timezone)
            VALUES (:id, :code, 'Other Facility', 'MH', 'Asia/Kolkata')
        """),
        {"id": other_facility_id, "code": f"OTH{uuid.uuid4().hex[:6]}"},
    )
    await db_session.execute(
        text("""
            INSERT INTO stock_locations (id, name, location_type, facility_id)
            VALUES (:id, 'Other Pharmacy', 'pharmacy', :fid)
        """),
        {"id": other_loc_id, "fid": other_facility_id},
    )
    await db_session.execute(
        text("""
            INSERT INTO inventory_items
                (id, name, generic_name, ingredient_code, strength, form, item_type, reorder_level)
            VALUES
                (:src, 'Amoxicillin 500mg Cap', 'Amoxicillin', 'J01CA04', '500mg', 'capsule', 'medicine', 50),
                (:same_form, 'Amoxicillin 250mg Cap', 'Amoxicillin', 'J01CA04', '250mg', 'capsule', 'medicine', 30),
                (:other_form, 'Amoxicillin 125mg Syrup', 'Amoxicillin', 'J01CA04', '125mg/5ml', 'syrup', 'medicine', 20),
                (:same_cls, 'Ampicillin 500mg Cap', 'Ampicillin', 'J01CA01', '500mg', 'capsule', 'medicine', 20),
                (:out_same, 'Amoxicillin Zero Stock', 'Amoxicillin', 'J01CA04', '500mg', 'capsule', 'medicine', 10),
                (:other_fac, 'Amoxicillin Other Hospital', 'Amoxicillin', 'J01CA04', '500mg', 'capsule', 'medicine', 10),
                (:unrel, 'Metformin 500mg Tab', 'Metformin', 'A10BA02', '500mg', 'tablet', 'medicine', 20)
        """),
        {
            "src": src_id,
            "same_form": same_ing_same_form_id,
            "other_form": same_ing_other_form_id,
            "same_cls": same_class_id,
            "out_same": same_ing_out_id,
            "other_fac": other_fac_item_id,
            "unrel": unrelated_id,
        },
    )
    future = date.today() + timedelta(days=180)
    for item_id, qty, loc in (
        (same_ing_same_form_id, 60, inventory_seed["location_id"]),
        (same_ing_other_form_id, 150, inventory_seed["location_id"]),
        (same_class_id, 90, inventory_seed["location_id"]),
        (unrelated_id, 200, inventory_seed["location_id"]),
        (other_fac_item_id, 500, other_loc_id),
    ):
        await db_session.execute(
            text("""
                INSERT INTO inventory_batches
                    (id, item_id, batch_number, expiry_date, quantity, stock_location_id)
                VALUES (:bid, :iid, :bno, :exp, :qty, :loc)
            """),
            {
                "bid": uuid.uuid4(),
                "iid": item_id,
                "bno": f"B-{uuid.uuid4().hex[:6]}",
                "exp": future,
                "qty": qty,
                "loc": loc,
            },
        )
    await db_session.flush()

    resp = await list_medicine_alternatives(
        db_session, item_id=src_id, facility_id=inventory_seed["facility_id"]
    )
    assert resp.source_item_id == src_id
    # Ordered: same_ingredient + same form -> same_ingredient + other form -> same_therapeutic_class
    assert [(a.item_id, a.match_reason) for a in resp.items] == [
        (same_ing_same_form_id, "same_ingredient"),
        (same_ing_other_form_id, "same_ingredient"),
        (same_class_id, "same_therapeutic_class"),
    ]
    assert all(a.total_available_quantity > 0 for a in resp.items)

    with pytest.raises(HTTPException) as missing:
        await list_medicine_alternatives(
            db_session, item_id=uuid.uuid4(), facility_id=inventory_seed["facility_id"]
        )
    assert missing.value.status_code == 404

    # Brand-stem fallback for completely uncoded medicines (NULL ingredient_code and generic_name)
    uncoded_src = uuid.uuid4()
    uncoded_alt = uuid.uuid4()
    await db_session.execute(
        text("""
            INSERT INTO inventory_items (id, name, form, item_type, reorder_level)
            VALUES
                (:src, 'TAB NOVABRANDX 120MG', 'tablet', 'medicine', 10),
                (:alt, 'TAB NOVABRANDX 180MG', 'tablet', 'medicine', 10)
        """),
        {"src": uncoded_src, "alt": uncoded_alt},
    )
    await db_session.execute(
        text("""
            INSERT INTO inventory_batches
                (id, item_id, batch_number, expiry_date, quantity, stock_location_id)
            VALUES (:bid, :iid, :bno, :exp, :qty, :loc)
        """),
        {
            "bid": uuid.uuid4(),
            "iid": uncoded_alt,
            "bno": f"B-{uuid.uuid4().hex[:6]}",
            "exp": future,
            "qty": 40,
            "loc": inventory_seed["location_id"],
        },
    )
    await db_session.flush()
    fallback_resp = await list_medicine_alternatives(
        db_session, item_id=uncoded_src, facility_id=inventory_seed["facility_id"]
    )
    assert [(a.item_id, a.match_reason) for a in fallback_resp.items] == [
        (uncoded_alt, "same_ingredient")
    ]
