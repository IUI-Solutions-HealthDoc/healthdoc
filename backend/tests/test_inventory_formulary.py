"""Tests for Indian brand formulary resolution and inventory item metadata maintenance."""
from __future__ import annotations

import uuid
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.inventory.formulary import extract_brand_stem, extract_strength, infer_medicine_metadata
from app.inventory.models import InventoryItem
from app.inventory.schemas import InventoryItemMetadataUpdate
from app.inventory.service import update_inventory_item_metadata


def test_formulary_resolves_common_indian_brands():
    assert infer_medicine_metadata("TAB ALLEGRA 120MG") == ("Fexofenadine", "120MG", "R06AX26")
    assert infer_medicine_metadata("INJ ACIVIR 500MG") == ("Aciclovir", "500MG", "J05AB01")
    assert infer_medicine_metadata("LANTUS SOLOSTAR 100 IU/ML") == ("Insulin glargine", "100 IU/ML", "A10AE04")
    assert infer_medicine_metadata("CAP CREON 10000") == ("Pancreatin", None, "A09AA02")
    assert infer_medicine_metadata("DOLO 650 MG TAB") == ("Paracetamol", "650 MG", "N02BE01")
    assert infer_medicine_metadata("TAB AKT 3") == ("Rifampicin + Isoniazid + Ethambutol", None, "J04AM05")
    assert infer_medicine_metadata("TAB AKT-4") == ("Rifampicin + Isoniazid + Pyrazinamide + Ethambutol", None, "J04AM06")
    assert infer_medicine_metadata("UNKNOWN BRAND 50MG") == (None, "50MG", None)


def test_formulary_word_boundaries_and_expanded_hospital_brands():
    # Word-boundary matching: short brand tokens must never hijack longer unrelated drugs.
    assert infer_medicine_metadata("TAB MOXIFLOXACIN 400MG") == ("Moxifloxacin", "400MG", "J01MA14")
    assert infer_medicine_metadata("CAP MOX 500MG") == ("Amoxicillin", "500MG", "J01CA04")
    assert infer_medicine_metadata("TAB PAN 40MG") == ("Pantoprazole", "40MG", "A02BC02")
    assert infer_medicine_metadata("TAB PAN-D") == ("Pantoprazole + Domperidone", None, "A02BC02")
    assert infer_medicine_metadata("CAP PANCREATIN 10000") == ("Pancreatin", None, "A09AA02")

    # Sample of expanded Shantideep & generic INN medicines
    for sample in (
        "TAB AMLOPRES 5MG",
        "TAB CONCOR 5MG",
        "TAB BRILINTA 90MG",
        "TAB CARDIVAS 3.125MG",
        "TAB FLEXON",
        "TAB LINID 600MG",
        "TAB MEDROL 4MG",
        "INJ NORAD 4MG",
        "TAB RIFAGUT 400MG",
        "CAP URIMAX 0.4MG",
        "TAB ZINCOVIT",
        "TAB DOXOLIN 400MG",
        "TAB FARONEM 200MG",
        "Morphine 10mg/ml",
        "Ibuprofen 400mg",
        "Iron and Folic Acid",
        "Normal Saline 500ml",
    ):
        generic, _strength, atc = infer_medicine_metadata(sample)
        assert generic is not None and atc is not None, f"Failed to resolve {sample}"


def test_brand_stem_and_strength_extraction():
    assert extract_strength("TAB AUGMENTIN 625MG") == "625MG"
    assert extract_brand_stem("TAB ALLEGRA 120MG") == "ALLEGRA"
    assert extract_brand_stem("TAB ALLEGRA 180MG") == "ALLEGRA"
    assert extract_brand_stem("CAP CREON 10000") == "CREON"
    assert extract_brand_stem("CAP CREON 25000") == "CREON"
    assert extract_brand_stem("AB") is None


@pytest.mark.asyncio
async def test_update_inventory_item_metadata_updates_and_audits(db, seed):
    dept, _room, user = seed
    item = InventoryItem(
        id=uuid.uuid4(),
        name="ALLEGRA 120MG",
        form="tablet",
        item_type="medicine",
        reorder_level=Decimal("10"),
        is_active=True,
    )
    db.add(item)
    await db.flush()

    updated = await update_inventory_item_metadata(
        db,
        item.id,
        InventoryItemMetadataUpdate(
            generic_name="Fexofenadine",
            strength="120 mg",
            ingredient_code="r06ax26",
            reorder_level=Decimal("25"),
        ),
        facility_id=dept.facility_id,
        actor_id=user.id,
    )
    assert updated.generic_name == "Fexofenadine"
    assert updated.strength == "120 mg"
    assert updated.ingredient_code == "R06AX26"
    assert updated.reorder_level == Decimal("25")

    with pytest.raises(HTTPException) as missing:
        await update_inventory_item_metadata(
            db,
            uuid.uuid4(),
            InventoryItemMetadataUpdate(generic_name="Test"),
            facility_id=dept.facility_id,
            actor_id=user.id,
        )
    assert missing.value.status_code == 404
