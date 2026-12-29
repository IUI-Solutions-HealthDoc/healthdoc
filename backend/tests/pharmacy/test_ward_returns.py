"""Unused ward stock coming back to the pharmacy (reported 28 Dec 2026)."""

import uuid
from decimal import Decimal

import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from pydantic import ValidationError

from app.pharmacy.schemas import (
    IndentApprovalRequest,
    IndentCreate,
    IndentItemCreate,
    PharmacyReturnCreate,
)
from app.pharmacy.service import (
    approve_indent,
    create_indent,
    create_pharmacy_return,
    issue_indent,
    list_pharmacy_returns,
    list_ward_issued_items,
)

pytestmark = pytest.mark.asyncio


async def _ward(db, seed, department_id):
    ward_id = uuid.uuid4()
    await db.execute(sa.text("INSERT INTO wards (id, name, facility_id, department_id) VALUES (:w, 'Male ward', :f, :d)"),
                     {"w": ward_id, "f": seed["facility_id"], "d": department_id})
    return ward_id


async def _issue(db, seed, quantity):
    who = {"facility_id": seed["facility_id"]}
    indent = await create_indent(
        db, IndentCreate(department_id=seed["department_id"], items=[
            IndentItemCreate(item_id=seed["medicine_id"], quantity_requested=Decimal(quantity))]),
        current_user_id=seed["pharmacist_id"], **who)
    await approve_indent(db, indent.id, IndentApprovalRequest(approve=True), current_user_id=seed["hod_id"], **who)
    await issue_indent(db, indent.id, current_user_id=seed["pharmacist_id"], **who)


async def _stock(db, batch_id):
    return await db.scalar(sa.text("SELECT quantity FROM inventory_batches WHERE id = :b"), {"b": batch_id})


def _return(seed, ward_id, batch_id, quantity, disposition="resalable"):
    return dict(facility_id=seed["facility_id"], user_id=seed["pharmacist_id"], payload=PharmacyReturnCreate(
        ward_id=ward_id, item_id=seed["medicine_id"], batch_id=batch_id, quantity=Decimal(quantity),
        return_reason="Not used", disposition=disposition))


async def test_a_ward_returns_no_more_than_it_was_issued(db_session, inventory_seed):
    db, seed, batch = db_session, inventory_seed, inventory_seed["early_batch_id"]
    ward_id = await _ward(db, seed, seed["department_id"])
    with pytest.raises(HTTPException) as nothing_issued:
        await create_pharmacy_return(db, **_return(seed, ward_id, batch, "1"))
    assert nothing_issued.value.detail["code"] == "item_not_issued_to_ward"

    await _issue(db, seed, "4")
    assert await _stock(db, batch) == 2
    line, = (await list_ward_issued_items(db, facility_id=seed["facility_id"], ward_id=ward_id)).items
    assert (line.batch_id, line.returnable_quantity) == (batch, 4)

    saved = await create_pharmacy_return(db, **_return(seed, ward_id, batch, "3"))
    assert (saved.ward_id, saved.patient_id) == (ward_id, None)
    assert await _stock(db, batch) == 5
    with pytest.raises(HTTPException) as too_many:
        await create_pharmacy_return(db, **_return(seed, ward_id, batch, "2"))
    assert too_many.value.detail["code"] == "return_exceeds_issued"
    listed = (await list_pharmacy_returns(db, facility_id=seed["facility_id"])).items
    assert [(r.ward_name, r.patient_name) for r in listed] == [("Male ward", None)]


async def test_a_ward_with_its_own_shelf_gives_the_units_up(db_session, inventory_seed):
    db, seed, batch = db_session, inventory_seed, inventory_seed["early_batch_id"]
    await db.execute(sa.text("INSERT INTO stock_locations (id, name, location_type, facility_id, department_id) "
                             "VALUES (uuid_generate_v4(), 'Ward shelf', 'ward', :f, :d)"),
                     {"f": seed["facility_id"], "d": seed["department_id"]})
    ward_id = await _ward(db, seed, seed["department_id"])
    await _issue(db, seed, "4")
    shelf = await db.scalar(sa.text(
        "SELECT b.id FROM inventory_batches b JOIN stock_locations l ON l.id = b.stock_location_id "
        "WHERE l.department_id = :d AND b.item_id = :i"), {"d": seed["department_id"], "i": seed["medicine_id"]})
    assert await _stock(db, shelf) == 4
    await create_pharmacy_return(db, **_return(seed, ward_id, batch, "1"))
    await create_pharmacy_return(db, **_return(seed, ward_id, batch, "1", "damaged"))
    assert (await _stock(db, shelf), await _stock(db, batch)) == (2, 3)


async def test_a_ward_without_a_department_or_elsewhere_is_refused(db_session, inventory_seed):
    db, seed, batch = db_session, inventory_seed, inventory_seed["early_batch_id"]
    ward_id = await _ward(db, seed, None)
    with pytest.raises(HTTPException) as refused:
        await create_pharmacy_return(db, **_return(seed, ward_id, batch, "1"))
    assert refused.value.detail["code"] == "ward_has_no_department"
    with pytest.raises(HTTPException) as unknown:
        await create_pharmacy_return(db, **_return(seed, uuid.uuid4(), batch, "1"))
    assert unknown.value.status_code == 404


async def test_a_return_names_one_source():
    line = dict(item_id=uuid.uuid4(), batch_id=uuid.uuid4(), quantity=1, return_reason="Patient went home", disposition="damaged")
    for source in ({}, {"patient_id": uuid.uuid4(), "ward_id": uuid.uuid4()}):
        with pytest.raises(ValidationError, match="patient or the ward"):
            PharmacyReturnCreate(**line, **source)
