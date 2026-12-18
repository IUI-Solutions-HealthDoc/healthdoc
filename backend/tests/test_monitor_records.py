"""Control-room patient records, diagnostics and ward services (1 Dec 2026).

Records name the patient, the doctor, what was prescribed and dispensed, and
lab and imaging with results; another facility's visits never appear.
Diagnostics count in-house and outsourced work. Services read occupancy from
admissions, not the bed mirror.
"""

import uuid
from datetime import UTC, datetime, timedelta

import pytest

from app.admissions.models import Admission, Bed, Ward
from app.equipment.models import Equipment
from app.monitor import records
from app.monitor.service import IST
from app.pathology.models import LabResult
from app.radiology.models import RadiologyOrderItem, RadiologyReport
from app.users.models import Facility
from tests.test_diagnostics_and_doctor_view import _consultation, _order

pytestmark = pytest.mark.asyncio


def _today():
    return datetime.now(UTC).astimezone(IST).date()


async def test_records_name_patient_doctor_medicines_and_results(db, seed):
    dept, _room, doctor = seed
    patient = await _consultation(db, dept, doctor, name="Sita Devi", when=datetime.now(UTC) - timedelta(minutes=30))
    from sqlalchemy import select

    from app.opd.models import Encounter, Visit
    from app.pathology.models import LabOrderItem
    item = (await db.execute(select(LabOrderItem))).scalars().first()
    db.add(LabResult(id=uuid.uuid4(), lab_order_item_id=item.id, version=1, is_current=True,
                     result_data={"S. Typhi O": "1:160"}, status="final", created_by=doctor.id))
    encounter = (await db.execute(select(Encounter).join(Visit).where(Visit.patient_id == patient.id))).scalars().first()
    rad = await _order(db, encounter, patient, doctor.id, "radiology")
    xray = RadiologyOrderItem(id=uuid.uuid4(), order_id=rad.id, accession_number=f"R{uuid.uuid4().hex[:8]}",
                              modality="xray", scan_type="X-ray chest PA", status="released",
                              processing="in_house", created_by=doctor.id)
    db.add(xray)
    await db.flush()
    db.add(RadiologyReport(id=uuid.uuid4(), radiology_order_item_id=xray.id, version=1, is_current=True,
                           findings="Clear lungs", impression="No active lesion", status="final", created_by=doctor.id))
    await db.flush()

    out = await records.patient_records(db, dept.facility_id, day_from=_today() - timedelta(days=1), day_to=_today())
    [row] = out["records"]
    assert (row["patient_name"], row["doctors"]) == ("Sita Devi", ["Dr. Test"])
    assert row["diagnoses"] == ["Typhoid fever (A01.0)"]
    assert [(m["medicine"], m["dispense_status"]) for m in row["medicines"]] == [("Tab Paracetamol 650", "not_dispensed")]
    assert [(t["test"], t["processing"], t["result"]) for t in row["lab_tests"]] == [("Widal", "outsourced", {"S. Typhi O": "1:160"})]
    assert [(i["study"], i["impression"]) for i in row["imaging"]] == [("X-ray chest PA", "No active lesion")]
    s = out["summary"]
    assert (s["visits"], s["lab_tests"], s["imaging"], s["outsourced"]) == (1, 1, 1, 1)

    found = await records.patient_records(db, dept.facility_id, day_from=_today() - timedelta(days=1),
                                          day_to=_today(), query="sita")
    missed = await records.patient_records(db, dept.facility_id, day_from=_today() - timedelta(days=1),
                                           day_to=_today(), query="mohan")
    assert len(found["records"]) == 1 and missed["records"] == []

    other = Facility(id=uuid.uuid4(), code=f"O{uuid.uuid4().hex[:5]}", name="Other", state_code="BR")
    db.add(other)
    await db.flush()
    assert (await records.patient_records(db, other.id, day_from=_today() - timedelta(days=1), day_to=_today()))["records"] == []


async def test_diagnostics_count_in_house_and_outsourced(db, seed):
    dept, _room, doctor = seed
    await _consultation(db, dept, doctor, name="Mohan Lal", when=datetime.now(UTC) - timedelta(minutes=30))
    out = await records.diagnostics(db, {dept.facility_id: "Test Facility"},
                                    day_from=_today() - timedelta(days=2), day_to=_today())
    assert out["totals"]["pathology"] == 1 and out["totals"]["outsourced"] == 1
    assert out["by_partner"] == {"SRL": 1}
    assert out["facilities"][0]["pending"] == 1
    assert len(out["daily"]) == 3


async def test_services_read_occupancy_from_admissions_and_list_equipment(db, seed):
    dept, _room, doctor = seed
    ward = Ward(id=uuid.uuid4(), name="Male ward", facility_id=dept.facility_id, is_active=True)
    db.add(ward)
    await db.flush()
    bed1 = Bed(id=uuid.uuid4(), ward_id=ward.id, bed_number="M-1", status="vacant")  # mirror says vacant
    bed2 = Bed(id=uuid.uuid4(), ward_id=ward.id, bed_number="M-2", status="cleaning")
    db.add_all([bed1, bed2])
    patient = await _consultation(db, dept, doctor, name="Ram", when=datetime.now(UTC))
    from sqlalchemy import select

    from app.opd.models import Visit
    visit = (await db.execute(select(Visit).where(Visit.patient_id == patient.id))).scalars().first()
    db.add(Admission(id=uuid.uuid4(), visit_id=visit.id, patient_id=patient.id, ward_id=ward.id, bed_id=bed1.id,
                     admitted_at=datetime.now(UTC), status="admitted", created_by=doctor.id))
    db.add(Equipment(id=uuid.uuid4(), facility_id=dept.facility_id, name="Centrifuge", category="laboratory",
                     status="down", status_reason="Motor", created_by=doctor.id, is_critical=False))
    await db.flush()
    out = await records.services(db, dept.facility_id, today=_today(), now=datetime.now(UTC))
    assert out["wards"] == [{"ward": "Male ward", "total": 2, "usable": 2, "occupied": 1, "vacant": 0, "cleaning": 1,
                             "maintenance": 0, "reserved": 0}]
    assert [(e["name"], e["status"]) for e in out["equipment"]] == [("Centrifuge", "down")]
