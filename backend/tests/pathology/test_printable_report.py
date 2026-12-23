"""The printable lab report answered 500 to everyone until 23 Dec 2026."""
import uuid

from tests.pathology.conftest import DOCTOR, LAB_TECH


def test_a_resulted_test_can_be_printed(client_as, seeded_order_id):
    item = client_as(DOCTOR).post(
        f"/api/v1/pathology/order-items?order_id={seeded_order_id}",
        json={"test_name": "Serum <Sodium>", "sample_type": "blood"},
    ).json()["data"]
    tech = client_as(LAB_TECH)
    report_url = f"/api/v1/pathology/order-items/{item['id']}/report"

    assert tech.get(report_url).status_code == 404, "nothing to print before a result exists"

    tech.put(
        f"/api/v1/pathology/order-items/{item['id']}/sample-collection",
        json={"barcode": f"BC-{uuid.uuid4().hex[:10]}"},
    )
    entered = tech.post(
        f"/api/v1/pathology/order-items/{item['id']}/results", json={"result_data": {"Sodium": "141"}}
    )
    assert entered.status_code == 201, entered.text

    report = tech.get(report_url)
    assert report.status_code == 200, report.text
    assert report.headers["content-type"].startswith("text/html")
    for expected in ("Lab Test Facility", item["accession_number"], "Serum &lt;Sodium&gt;", "141"):
        assert expected in report.text
