"""One hospital may not change the lists every hospital reads, and results are audited by id."""
from __future__ import annotations

import uuid
from decimal import Decimal

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.audit.models import AuditLog
from app.auth.deps import DbUser
from app.inventory.models import InventoryItem
from app.inventory.schemas import InventoryItemMetadataUpdate
from app.inventory.service import update_inventory_item_metadata
from app.pathology.models import LabAnalyte, LabOrderItem
from app.pathology.router import (
    create_lab_analyte,
    enter_result,
    ingest_lis_result,
    update_lab_analyte,
)
from app.pathology.schemas import (
    LabAnalyteCreate,
    LabAnalyteUpdate,
    LabResultCreate,
    LisIngestRequest,
)
from app.radiology.models import RadiologyOrderItem
from app.radiology.router import draft_radiology_report, sign_off_radiology_report
from app.radiology.schemas import RadiologyReportCreate, RadiologyReportSignOff
from app.users.models import Facility
from tests.test_suite_6_alerts_lis_pacs_returns import _setup_suite_6_environment

pytestmark = pytest.mark.asyncio


def _actor(user) -> DbUser:
    return DbUser(id=user.id, keycloak_sub=user.keycloak_sub, username=user.username,
                  facility_id=user.facility_id, roles=["admin"])


async def _other_hospital(db, *, is_active=True):
    db.add(Facility(id=uuid.uuid4(), code="OTHER", name="Other Hospital", state_code="MH", is_active=is_active))
    await db.flush()


async def _trail(db, resource_type):
    return (await db.execute(
        select(AuditLog).where(AuditLog.resource_type == resource_type).order_by(AuditLog.created_at)
    )).scalars().all()


async def _medicine(db, **fields):
    item = InventoryItem(id=uuid.uuid4(), name="Morphine 10mg", item_type="medicine",
                         is_controlled_drug=True, ingredient_code="N02AA01", **fields)
    db.add(item)
    await db.flush()
    return item


async def test_a_shared_medicine_cannot_be_changed_by_one_of_several_hospitals(db, seed):
    dept, _room, user = seed
    item = await _medicine(db)
    await _other_hospital(db)
    with pytest.raises(HTTPException) as refused:
        await update_inventory_item_metadata(
            db, item.id, InventoryItemMetadataUpdate(is_controlled_drug=False, ingredient_code="A01"),
            facility_id=dept.facility_id, actor_id=user.id)
    assert (refused.value.status_code, refused.value.detail["code"]) == (409, "shared_catalogue_entry")
    assert (item.is_controlled_drug, item.ingredient_code) == (True, "N02AA01")
    assert await _trail(db, "inventory_items") == []


@pytest.mark.parametrize("own", [True, False])
async def test_a_hospital_edits_its_own_medicine_or_a_list_only_it_uses(db, seed, own):
    dept, _room, user = seed
    item = await _medicine(db, owning_department_id=dept.id if own else None)
    await _other_hospital(db, is_active=own)
    out = await update_inventory_item_metadata(
        db, item.id, InventoryItemMetadataUpdate(reorder_level=Decimal("25")),
        facility_id=dept.facility_id, actor_id=user.id)
    assert out.reorder_level == Decimal("25")


async def _potassium(db):
    analyte = LabAnalyte(id=uuid.uuid4(), test_code="K", analyte_code="K", analyte_name="Potassium",
                         critical_high=Decimal("6.5"), version=1)
    db.add(analyte)
    await db.flush()
    return analyte


async def test_lab_ranges_cannot_be_changed_by_one_of_several_hospitals(db, seed):
    _dept, _room, user = seed
    analyte = await _potassium(db)
    await _other_hospital(db)
    for attempt in (
        update_lab_analyte(_actor(user), analyte.id, LabAnalyteUpdate(critical_high=Decimal("9")), db),
        create_lab_analyte(_actor(user), LabAnalyteCreate(
            test_code="K", analyte_code="K", analyte_name="Potassium", critical_high=Decimal("9")), db),
    ):
        with pytest.raises(HTTPException) as refused:
            await attempt
        assert refused.value.status_code == 409
    rows = (await db.execute(select(LabAnalyte))).scalars().all()
    assert [row.critical_high for row in rows] == [Decimal("6.5")]


async def test_a_changed_lab_range_leaves_both_numbers_in_the_trail(db, seed):
    _dept, _room, user = seed
    analyte = await _potassium(db)
    await update_lab_analyte(_actor(user), analyte.id, LabAnalyteUpdate(critical_high=Decimal("6")), db)
    [row] = await _trail(db, "lab_analytes")
    assert row.resource_id == analyte.id
    assert Decimal(row.old_value["critical_high"]) == Decimal("6.5")
    assert Decimal(row.new_value["critical_high"]) == Decimal("6")


@pytest.mark.parametrize("analyser", [True, False])
async def test_the_trail_names_the_lab_result(db, analyser):
    *_, order, tech, _doctor = await _setup_suite_6_environment(db)
    item = LabOrderItem(id=uuid.uuid4(), order_id=order.id, test_code="HB", test_name="Haemoglobin",
                        sample_type="blood", barcode="BC-1", accession_number="LAB-1", status="in_progress",
                        specimen_status="received", created_by=tech.id)
    db.add(item)
    await db.flush()
    if analyser:
        result = await ingest_lis_result(tech, LisIngestRequest(barcode="BC-1", results={"HB": 13}), db)
    else:
        result = await enter_result(tech, item.id, LabResultCreate(result_data={"HB": 13}), db, None)
    assert [row.resource_id for row in await _trail(db, "lab_results")] == [result.id]


async def test_the_trail_names_the_radiology_draft_and_who_drafted_what_was_signed(db, monkeypatch):
    async def not_published(*args, **kwargs):
        return None

    monkeypatch.setattr("app.integrations.abdm.hip.publisher.publish_order_document", not_published)
    *_, order, signer, drafter = await _setup_suite_6_environment(db)
    item = RadiologyOrderItem(id=uuid.uuid4(), order_id=order.id, modality="xray", scan_type="Chest PA",
                              accession_number="RAD-1", status="scanned", created_by=drafter.id)
    db.add(item)
    await db.flush()
    draft = await draft_radiology_report(
        drafter, item.id, RadiologyReportCreate(findings="Clear", impression="Normal"), db, None)
    final = await sign_off_radiology_report(signer, item.id, RadiologyReportSignOff(), db, None)
    rows = {row.resource_id: row for row in await _trail(db, "radiology_reports")}
    assert set(rows) == {draft.id, final.id}
    assert rows[final.id].user_id == signer.id
    assert rows[final.id].new_value["drafted_by"] == str(drafter.id)
