"""Ward stock: what a ward should have, less what is out and what was lost."""

import uuid

import pytest
from fastapi import HTTPException

from app.admissions.models import Ward
from app.laundry import router as laundry
from tests.test_dietary_laundry_housekeeping import (
    _admitted,
    _advance,
    _batch,
    _Caller,
    _key,
    _other_facility_caller,
)


async def _set_levels(db, caller, ward, **levels):
    return await laundry.set_ward_stock(
        ward.id,
        laundry.ParsSave(levels=[laundry.ParLine(item_type=k, par_quantity=v) for k, v in levels.items()]),
        current_db_user=caller, idempotency_key=_key(), db=db,
    )


async def _wash_and_return(db, caller, batch, **counts):
    await _advance(db, caller, batch.id, "washing")
    await _advance(db, caller, batch.id, "ready")
    await _advance(db, caller, batch.id, "returned", [
        laundry.ReturnCount(item_type=k, returned=returned, condemned=condemned)
        for k, (returned, condemned) in counts.items()
    ])


def _lines(stock):
    return {i.item_type: (i.par_quantity, i.at_laundry, i.lost, i.in_ward) for i in stock.items}


async def test_ward_stock_follows_linen_out_lost_and_replaced(db, seed):
    caller, ward, _bed, _admission = await _admitted(db, seed)
    before = await _batch(db, caller, ward)
    await _wash_and_return(db, caller, before, bed_sheet=(5, 5), blanket=(2, 0))
    # What was lost before a level existed is not held against it.
    assert _lines(await _set_levels(db, caller, ward, bed_sheet=40)) == {"bed_sheet": (40, 0, 0, 40)}

    batch = await _batch(db, caller, ward)
    out = await laundry.ward_stock(ward.id, current_db_user=caller, db=db)
    assert _lines(out) == {"bed_sheet": (40, 10, 0, 30), "blanket": (None, 2, 0, None)}
    await _wash_and_return(db, caller, batch, bed_sheet=(7, 1), blanket=(2, 0))
    assert _lines(await laundry.ward_stock(ward.id, current_db_user=caller, db=db)) == {"bed_sheet": (40, 0, 3, 37)}

    # The same level again means the three were replaced. Zero stops tracking.
    assert _lines(await _set_levels(db, caller, ward, bed_sheet=40)) == {"bed_sheet": (40, 0, 0, 40)}
    assert _lines(await _set_levels(db, caller, ward, bed_sheet=0)) == {}


async def test_ward_stock_belongs_to_the_ward_and_the_facility(db, seed):
    caller, ward, _bed, _admission = await _admitted(db, seed)
    dept, _room, _doctor = seed
    other = Ward(id=uuid.uuid4(), name="Other ward", facility_id=dept.facility_id, is_active=True)
    db.add(other)
    await db.flush()
    await _set_levels(db, caller, ward, towel=12)
    assert _lines(await laundry.ward_stock(other.id, current_db_user=caller, db=db)) == {}

    stranger = await _other_facility_caller(db)
    with pytest.raises(HTTPException) as read:
        await laundry.ward_stock(ward.id, current_db_user=stranger, db=db)
    with pytest.raises(HTTPException) as write:
        await _set_levels(db, stranger, ward, towel=1)
    assert (read.value.status_code, write.value.status_code) == (404, 404)

    hod = _Caller(dept.facility_id, caller.id, ["hod"])
    hod.department_id = None
    with pytest.raises(HTTPException) as unassigned:
        await _set_levels(db, hod, ward, towel=1)
    assert unassigned.value.status_code == 404


async def test_a_retried_level_save_does_not_forgive_later_losses(db, seed):
    caller, ward, _bed, _admission = await _admitted(db, seed)
    body = laundry.ParsSave(levels=[laundry.ParLine(item_type="bed_sheet", par_quantity=40)])
    key = _key()
    await laundry.set_ward_stock(ward.id, body, current_db_user=caller, idempotency_key=key, db=db)
    batch = await _batch(db, caller, ward)
    await _wash_and_return(db, caller, batch, bed_sheet=(8, 0), blanket=(2, 0))
    await laundry.set_ward_stock(ward.id, body, current_db_user=caller, idempotency_key=key, db=db)
    assert _lines(await laundry.ward_stock(ward.id, current_db_user=caller, db=db)) == {"bed_sheet": (40, 0, 2, 38)}


def test_a_nurse_reads_ward_stock_but_cannot_set_it():
    def allowed(method):
        route = next(r for r in laundry.router.routes if r.path.endswith("/stock") and method in r.methods)
        return [
            cell.cell_contents for dep in route.dependencies
            for cell in (getattr(dep.dependency, "__closure__", None) or ())
            if isinstance(cell.cell_contents, (set, frozenset, tuple))
        ]
    assert all("nurse" in roles for roles in allowed("GET"))
    assert any("nurse" not in roles and "supervisor" in roles for roles in allowed("POST"))


def test_a_level_is_given_once_per_item():
    line = laundry.ParLine(item_type="towel", par_quantity=2)
    with pytest.raises(ValueError):
        laundry.ParsSave(levels=[line, line])
