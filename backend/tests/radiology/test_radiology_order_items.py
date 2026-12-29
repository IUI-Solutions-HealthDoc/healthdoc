from datetime import UTC, datetime, timedelta
import uuid
import pytest

from tests._lab_seed import ENCOUNTER_ID, PATIENT_ID
from tests.radiology.conftest import RADIOLOGIST, RADIOLOGY_TECH, DOCTOR


# RAD_TECH kept as an alias so the test bodies below read unchanged.
RAD_TECH = RADIOLOGY_TECH


def test_create_radiology_order_item(client_as, seeded_order_id):
    client = client_as(DOCTOR)
    order_id = seeded_order_id
    resp = client.post(
        f"/api/v1/radiology/order-items?order_id={order_id}",
        json={"modality": "xray", "scan_type": "Chest X-Ray"},
    )
    assert resp.status_code == 201
    body = resp.json()["data"]
    assert body["status"] == "placed"
    assert body["accession_number"].startswith("RAD-")


def test_scan_complete_requires_scheduled_status(client_as, seeded_order_id):
    doc_client = client_as(DOCTOR)
    order_id = seeded_order_id
    item = doc_client.post(
        f"/api/v1/radiology/order-items?order_id={order_id}",
        json={"modality": "xray", "scan_type": "Chest X-Ray"},
    ).json()["data"]

    tech_client = client_as(RAD_TECH)
    resp = tech_client.put(
        f"/api/v1/radiology/order-items/{item['id']}/scan-complete",
        json={},
    )
    assert resp.status_code == 409


def test_draft_and_sign_off_report(client_as, seeded_order_id):
    doc_client = client_as(DOCTOR)
    order_id = seeded_order_id
    item = doc_client.post(
        f"/api/v1/radiology/order-items?order_id={order_id}",
        json={"modality": "xray", "scan_type": "Chest X-Ray"},
    ).json()["data"]

    rad_client = client_as(RADIOLOGIST)
    draft = rad_client.post(
        f"/api/v1/radiology/order-items/{item['id']}/reports",
        json={"findings": "No acute findings.", "impression": "Normal chest X-ray."},
    )
    assert draft.status_code == 201
    assert draft.json()["data"]["status"] == "preliminary"

    signed = rad_client.put(
        f"/api/v1/radiology/order-items/{item['id']}/reports/sign-off",
        json={},
    )
    assert signed.status_code == 200
    body = signed.json()["data"]
    assert body["status"] == "final"
    assert body["version"] == 2
    assert body["tat_minutes"] is not None


def test_list_radiology_order_items(client_as, seeded_order_id):
    client = client_as(DOCTOR)
    resp = client.get("/api/v1/radiology/order-items")
    assert resp.status_code == 200
    body = resp.json()["data"]
    assert "items" in body
    assert "total" in body


def test_radiology_tech_can_update_pacs_metadata_before_release_but_not_after(client_as, seeded_order_id):
    doc_client = client_as(DOCTOR)
    item = doc_client.post(
        f"/api/v1/radiology/order-items?order_id={seeded_order_id}",
        json={"modality": "ct", "scan_type": "CT Head"},
    ).json()["data"]

    tech_client = client_as(RAD_TECH)
    sched = tech_client.put(
        f"/api/v1/radiology/order-items/{item['id']}/schedule",
        json={"scheduled_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(), "machine_id": "CT-01"},
    )
    assert sched.status_code == 200

    comp = tech_client.put(
        f"/api/v1/radiology/order-items/{item['id']}/scan-complete",
        json={"pacs_study_uid": "1.2.840.10008.1", "contrast_used": True, "radiation_dose": "1.5 mSv"},
    )
    assert comp.status_code == 200
    assert comp.json()["data"]["pacs_study_uid"] == "1.2.840.10008.1"

    patch = tech_client.patch(
        f"/api/v1/radiology/order-items/{item['id']}/pacs",
        json={"pacs_study_uid": "1.2.840.10008.2", "radiation_dose": "1.8 mSv"},
    )
    assert patch.status_code == 200
    assert patch.json()["data"]["pacs_study_uid"] == "1.2.840.10008.2"

    # Release the report; subsequent PACS mutations must be refused with 409.
    rad_client = client_as(RADIOLOGIST)
    assert rad_client.post(
        f"/api/v1/radiology/order-items/{item['id']}/reports",
        json={"findings": "Normal parenchyma.", "impression": "No acute intracranial hemorrhage."},
    ).status_code == 201
    assert rad_client.put(
        f"/api/v1/radiology/order-items/{item['id']}/reports/sign-off",
        json={},
    ).status_code == 200

    tech_client = client_as(RAD_TECH)
    blocked = tech_client.patch(
        f"/api/v1/radiology/order-items/{item['id']}/pacs",
        json={"pacs_study_uid": "1.2.840.10008.999"},
    )
    assert blocked.status_code == 409


def test_cancelling_the_last_scan_closes_the_order(client_as, seeded_order_id):
    """The ward went on seeing a cancelled scan as an open order."""
    # An order of its own: the seeded one collects the other tests' scans.
    order = client_as(DOCTOR).post("/api/v1/orders", headers={"Idempotency-Key": str(uuid.uuid4())}, json={
        "encounter_id": str(ENCOUNTER_ID), "patient_id": str(PATIENT_ID), "order_type": "radiology"})
    assert order.status_code == 201, order.text
    order_id = order.json()["data"]["id"]
    items = [client_as(DOCTOR).post(
        f"/api/v1/radiology/order-items?order_id={order_id}",
        json={"modality": "xray", "scan_type": name},
    ).json()["data"]["id"] for name in ("Chest PA", "Chest lateral")]
    statuses = []
    for item_id in items:
        cancelled = client_as(RAD_TECH).put(
            f"/api/v1/radiology/order-items/{item_id}/cancel", json={"reason": "Ordered by mistake"})
        assert cancelled.status_code == 200, cancelled.text
        statuses.append(client_as(DOCTOR).get(f"/api/v1/orders/{order_id}").json()["data"]["status"])
    assert statuses == ["placed", "cancelled"]
