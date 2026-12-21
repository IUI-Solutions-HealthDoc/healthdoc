"""Control-room analytics and the public pharmacy-stock page.

Analytics: daily series and per-facility figures must come out of the source
rows exactly, stay inside the officer's grant, and withhold small cells.
Pharmacy stock: published facilities only, usable unexpired stock only, and
nothing beyond medicine names, quantities, expiry and MRP.
"""

import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.admissions.models import Admission, Bed, Discharge, Ward
from app.auth.deps import AuthUser
from app.availability import router as availability
from app.inventory.models import InventoryBatch, InventoryItem, StockLedger, StockLocation
from app.monitor import router as monitor_router
from app.monitor import service
from app.monitor.models import DiagnosisDailyCount, MonitorScope
from app.opd.models import Visit
from app.patients.models import Patient
from app.users.models import Facility, User

pytestmark = pytest.mark.asyncio

NOW = datetime(2026, 11, 30, 6, 0, tzinfo=UTC)  # 11:30 IST
TODAY = date(2026, 11, 30)


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch):
    monkeypatch.setattr(service, "utcnow", lambda: NOW)


def _at(day: date, hour: int = 10) -> datetime:
    # 10:00 IST
    return datetime(day.year, day.month, day.day, hour, 0, tzinfo=UTC) - timedelta(hours=5, minutes=30)


async def _facility(db, *, district="Mathura", publish_stock=False):
    facility = Facility(id=uuid.uuid4(), code=f"A{uuid.uuid4().hex[:6].upper()}", name=f"H {district}",
                        state_code="UP", district=district, timezone="Asia/Kolkata",
                        publish_pharmacy_stock=publish_stock)
    db.add(facility)
    await db.flush()
    user = User(id=uuid.uuid4(), keycloak_sub=uuid.uuid4().hex, username=f"u{uuid.uuid4().hex[:8]}",
                full_name="Staff", facility_id=facility.id)
    db.add(user)
    await db.flush()
    return facility, user


async def _grant(db, sub, district="Mathura"):
    db.add(MonitorScope(id=uuid.uuid4(), keycloak_sub=sub, username=f"m-{sub[:6]}", state_code="UP",
                        district=district, granted_by_sub="platform"))
    await db.flush()


async def _ward(db, facility, beds=4):
    ward = Ward(id=uuid.uuid4(), facility_id=facility.id, name="General")
    db.add(ward)
    await db.flush()
    rows = [Bed(id=uuid.uuid4(), ward_id=ward.id, bed_number=f"B{i}", status="vacant") for i in range(beds)]
    db.add_all(rows)
    await db.flush()
    return ward, rows


async def _stay(db, facility, user, ward, bed, *, sex="male", age=40, admitted: date, discharged: date | None):
    patient = Patient(id=uuid.uuid4(), uhid=f"U{uuid.uuid4().hex[:10]}", full_name="Patient", sex=sex,
                      age_years=age, identity_path="demographics_only", facility_id=facility.id, created_by=user.id)
    db.add(patient)
    await db.flush()
    visit = Visit(id=uuid.uuid4(), visit_number=f"V{uuid.uuid4().hex[:10]}", patient_id=patient.id,
                  facility_id=facility.id, visit_type="ipd", status="completed" if discharged else "in_service",
                  visit_date=_at(admitted), created_by=user.id)
    db.add(visit)
    await db.flush()
    admission = Admission(id=uuid.uuid4(), visit_id=visit.id, patient_id=patient.id, ward_id=ward.id, bed_id=bed.id,
                          admitted_at=_at(admitted), status="discharged" if discharged else "admitted",
                          created_by=user.id)
    db.add(admission)
    await db.flush()
    if discharged:
        db.add(Discharge(id=uuid.uuid4(), admission_id=admission.id, discharged_at=_at(discharged, 12),
                         discharge_type="discharged", created_by=user.id))
        await db.flush()
    return patient


def _officer(sub):
    return AuthUser(sub=sub, username="officer", roles=["monitor"])


async def _analytics(db, sub, **kw):
    return await monitor_router.get_analytics(user=_officer(sub), db=db, days=kw.get("days", 30),
                                              district=kw.get("district"), facility_id=kw.get("facility_id"))


# ---------------------------------------------------------------- analytics


async def test_daily_flow_and_census_come_from_the_stays(db):
    facility, user = await _facility(db)
    ward, beds = await _ward(db, facility, beds=4)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    # In on the 20th, out on the 23rd; in on the 22nd, still in.
    await _stay(db, facility, user, ward, beds[0], admitted=date(2026, 11, 20), discharged=date(2026, 11, 23))
    await _stay(db, facility, user, ward, beds[1], admitted=date(2026, 11, 22), discharged=None)
    out = await _analytics(db, sub)
    by_day = {d["day"]: d for d in out.daily}
    assert by_day["2026-11-20"]["admissions"] == 1 and by_day["2026-11-20"]["census"] == 1
    assert by_day["2026-11-22"]["census"] == 2 and by_day["2026-11-22"]["occupancy_percent"] == 50
    assert by_day["2026-11-23"]["discharges"] == 1 and by_day["2026-11-23"]["census"] == 1
    assert by_day["2026-11-30"]["census"] == 1
    assert out.totals["admitted_now"] == 1 and out.totals["beds_total"] == 4
    assert out.facilities[0]["average_stay_days"] == pytest.approx(3.1, abs=0.1)
    assert out.end == TODAY and len(out.daily) == 30


async def test_facility_discharges_and_stay_match_the_summary_card(db):
    """Card said 325, table said 275: the table only counted stays that also began in the window."""
    facility, user = await _facility(db)
    ward, beds = await _ward(db, facility, beds=4)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    window_start = TODAY - timedelta(days=29)
    # Admitted long before the window, discharged inside it: a 20-day stay.
    await _stay(db, facility, user, ward, beds[0], admitted=window_start - timedelta(days=10),
                discharged=window_start + timedelta(days=10))
    # In and out inside the window: a 2-day stay.
    await _stay(db, facility, user, ward, beds[1], admitted=date(2026, 11, 20), discharged=date(2026, 11, 22))
    out = await _analytics(db, sub)
    [row] = out.facilities
    assert out.totals["discharges"] == row["discharges"] == 2
    assert row["admissions"] == 1
    assert row["average_stay_days"] == pytest.approx(11.0, abs=0.1)


async def test_analytics_stay_inside_the_grant(db):
    mine, user = await _facility(db, district="Mathura")
    other, other_user = await _facility(db, district="Agra")
    ward, beds = await _ward(db, other)
    await _stay(db, other, other_user, ward, beds[0], admitted=date(2026, 11, 25), discharged=None)
    sub = uuid.uuid4().hex
    await _grant(db, sub, district="Mathura")
    out = await _analytics(db, sub)
    assert [f["name"] for f in out.facilities] == [mine.name]
    assert out.totals["admissions"] == 0
    with pytest.raises(HTTPException) as refused:
        await _analytics(db, sub, facility_id=other.id)
    assert refused.value.status_code == 404


async def test_no_grant_is_refused(db):
    with pytest.raises(HTTPException) as refused:
        await _analytics(db, uuid.uuid4().hex)
    assert refused.value.status_code == 403


async def test_small_cells_are_withheld_not_zeroed(db):
    facility, user = await _facility(db)
    ward, beds = await _ward(db, facility, beds=8)
    sub = uuid.uuid4().hex
    await _grant(db, sub)
    for i in range(6):
        await _stay(db, facility, user, ward, beds[i], sex="male", age=50, admitted=date(2026, 11, 25), discharged=None)
    await _stay(db, facility, user, ward, beds[6], sex="female", age=50, admitted=date(2026, 11, 25), discharged=None)
    db.add(DiagnosisDailyCount(id=uuid.uuid4(), facility_id=facility.id, day=date(2026, 11, 25), icd_version="icd10",
                               icd_code="A09", patients=2))
    await db.flush()
    out = await _analytics(db, sub)
    band = next(r for r in out.age_sex if r["band"] == "45-59")
    assert band["male"] == 6 and band["female"] is None
    assert out.top_diagnoses == [{"icd_code": "A09", "title": None, "patients": None}]


# ---------------------------------------------------------------- public pharmacy stock


async def _stock(db, facility, user, *, name, qty, expiry, reorder=10, location_type="pharmacy", mrp="12.50"):
    location = StockLocation(id=uuid.uuid4(), name=f"{location_type}", location_type=location_type,
                             facility_id=facility.id)
    item = InventoryItem(id=uuid.uuid4(), name=name, form="tablet", item_type="medicine",
                         reorder_level=Decimal(reorder))
    db.add_all([location, item])
    await db.flush()
    batch = InventoryBatch(id=uuid.uuid4(), item_id=item.id, batch_number="B1", expiry_date=expiry,
                           quantity=Decimal(0), issue_rate_mrp=Decimal(mrp), purchase_rate=Decimal("9.99"),
                           stock_location_id=location.id)
    db.add(batch)
    await db.flush()
    if qty:
        # Quantity moves only through the ledger (trg_stock_ledger_apply_to_batch).
        db.add(StockLedger(id=uuid.uuid4(), item_id=item.id, batch_id=batch.id, transaction_type="purchase",
                           quantity=Decimal(qty), performed_by=user.id))
        await db.flush()


async def test_published_stock_lists_usable_quantities_only(db):
    facility, user = await _facility(db, publish_stock=True)
    await _stock(db, facility, user, name="Tab Plenty", qty=50, expiry=TODAY + timedelta(days=200))
    await _stock(db, facility, user, name="Tab Short", qty=3, expiry=TODAY + timedelta(days=200))
    await _stock(db, facility, user, name="Tab Expired", qty=40, expiry=date(2020, 1, 31))
    await _stock(db, facility, user, name="Lab Reagent", qty=40, expiry=TODAY + timedelta(days=200),
                 location_type="lab")
    out = await availability.public_pharmacy_stock(facility_id=facility.id, db=db)
    rows = {i.name: i for i in out.items}
    assert set(rows) == {"Tab Plenty", "Tab Short", "Tab Expired"}
    assert (rows["Tab Plenty"].available, rows["Tab Plenty"].status) == (50, "in_stock")
    assert rows["Tab Short"].status == "low"
    assert (rows["Tab Expired"].available, rows["Tab Expired"].status, rows["Tab Expired"].nearest_expiry) == (0, "out", None)
    assert (out.in_stock, out.low, out.out) == (1, 1, 1)
    # The purchase price never leaves: assert the exact field set and the
    # price values, not a substring of the JSON, which a timestamp such as
    # "...:49.99" can contain (CI on main, 30 Nov 2026).
    dumped = out.model_dump()
    assert {key for item in dumped["items"] for key in item} == {
        "name", "form", "available", "status", "nearest_expiry", "mrp"}
    assert {item["mrp"] for item in dumped["items"]} <= {Decimal("12.50"), None}


async def test_unpublished_or_unknown_stock_is_404(db):
    facility, user = await _facility(db, publish_stock=False)
    await _stock(db, facility, user, name="Tab Hidden", qty=50, expiry=TODAY + timedelta(days=200))
    for facility_id in (facility.id, uuid.uuid4()):
        with pytest.raises(HTTPException) as refused:
            await availability.public_pharmacy_stock(facility_id=facility_id, db=db)
        assert refused.value.status_code == 404


async def test_analytics_short_items_include_facility_and_support_facility_filter(db):
    fac_a, user_a = await _facility(db, district="Mathura")
    fac_b, user_b = await _facility(db, district="Mathura")
    fac_a.name = "PHC Mathura North"
    fac_b.name = "CHC Mathura South"
    await db.flush()
    await _stock(db, fac_a, user_a, name="Amoxicillin 500", qty=2, expiry=TODAY + timedelta(days=120), reorder=10)
    await _stock(db, fac_b, user_b, name="Amoxicillin 500", qty=3, expiry=TODAY + timedelta(days=120), reorder=10)
    sub = uuid.uuid4().hex
    await _grant(db, sub, district="Mathura")

    all_out = await _analytics(db, sub, district="Mathura")
    short = all_out.pharmacy["short_items"]
    assert len(short) == 2
    assert {(row["facility_id"], row["facility_name"]) for row in short} == {
        (str(fac_a.id), "PHC Mathura North"),
        (str(fac_b.id), "CHC Mathura South"),
    }

    one_out = await _analytics(db, sub, district="Mathura", facility_id=fac_a.id)
    assert len(one_out.pharmacy["short_items"]) == 1
    assert one_out.pharmacy["short_items"][0]["facility_id"] == str(fac_a.id)
    assert one_out.pharmacy["short_items"][0]["facility_name"] == "PHC Mathura North"
