"""
Service-layer tests for app.admissions.service -- admit_patient,
transfer_patient. Discharge tests land in the follow-up PR stacked on
this one, alongside discharge_patient() itself.
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from app.admissions import service
from app.admissions.models import DischargeNotification, PatientMovementLog
from app.integrations.abdm.fhir.models import FhirBundleTransaction
from app.outbox.models import OutboxEvent
from app.audit.models import AuditLog
from tests.admissions.conftest import seed_bed, seed_patient, seed_visit, seed_ward

pytestmark = pytest.mark.asyncio


async def _last_audit_log(db, resource_id):
    """Ordered by chain_seq, not created_at -- two audit rows for the
    same resource (e.g. admit then transfer) can land in the same
    SQLite timestamp tick, so created_at ties and doesn't reliably
    reflect insertion order. chain_seq is stamped monotonically by
    the root conftest's before_insert listener specifically for this
    (it mirrors audit_logs.chain_seq, the real per-facility ordering
    column -- schema.md §3 0003)."""
    result = await db.execute(
        select(AuditLog).where(AuditLog.resource_id == resource_id).order_by(AuditLog.chain_seq.desc())
    )
    return result.scalars().first()


class TestAdmitPatient:
    async def test_admit_creates_admission_and_occupies_bed(self, db, seed, visit, ward, bed):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
            reason="observation",
        )
        assert admission.status == "admitted"
        assert admission.patient_id == visit.patient_id

        await db.refresh(bed)
        assert bed.status == "occupied"

        log = await _last_audit_log(db, admission.id)
        assert log is not None
        assert log.action == "create"
        assert log.resource_type == "admissions"
        assert log.new_value["bed_id"] == str(bed.id)

    async def test_admit_into_nonexistent_bed_raises(self, db, seed, visit, ward):
        _dept, _room, doctor = seed
        with pytest.raises(service.BedNotFound):
            await service.admit_patient(
                db, visit_id=visit.id, ward_id=ward.id, bed_id=uuid.uuid4(), created_by=doctor.id,
            )

    async def test_admit_into_occupied_bed_raises_before_touching_db_constraint(
        self, db, seed, visit, ward, bed,
    ):
        _dept, _room, doctor = seed
        await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        other_patient = await seed_patient(db, facility_id=visit.facility_id, created_by=doctor.id)
        other_visit = await seed_visit(
            db, facility_id=visit.facility_id, patient_id=other_patient.id, created_by=doctor.id,
        )
        with pytest.raises(service.BedNotAvailable):
            await service.admit_patient(
                db, visit_id=other_visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
            )

    async def test_admit_with_nonexistent_visit_raises(self, db, seed, ward, bed):
        _dept, _room, doctor = seed
        with pytest.raises(service.VisitNotFound):
            await service.admit_patient(
                db, visit_id=uuid.uuid4(), ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
            )


class TestTransferPatient:
    async def test_transfer_moves_ward_and_bed_and_frees_old_bed(self, db, seed, visit, ward, bed):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        to_ward = await seed_ward(db, facility_id=visit.facility_id, name="Ward 2")
        to_bed = await seed_bed(db, ward_id=to_ward.id, bed_number="1")

        moved = await service.transfer_patient(
            db, admission=admission, to_ward_id=to_ward.id, to_bed_id=to_bed.id,
            moved_by=doctor.id, reason="ICU downgrade",
        )
        assert moved.ward_id == to_ward.id
        assert moved.bed_id == to_bed.id

        await db.refresh(bed)
        await db.refresh(to_bed)
        # The bed left behind waits for housekeeping (0104), it is not vacant yet.
        assert bed.status == "cleaning"
        assert to_bed.status == "occupied"

        result = await db.execute(
            select(PatientMovementLog).where(PatientMovementLog.admission_id == admission.id)
        )
        movement = result.scalar_one()
        assert movement.from_bed_id == bed.id
        assert movement.to_bed_id == to_bed.id

        log = await _last_audit_log(db, admission.id)
        assert log.action == "transfer"
        assert log.old_value["bed_id"] == str(bed.id)
        assert log.new_value["bed_id"] == str(to_bed.id)

    async def test_transfer_into_occupied_bed_raises(self, db, seed, visit, ward, bed):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        occupied_bed = await seed_bed(db, ward_id=ward.id, bed_number="2")
        other_patient = await seed_patient(db, facility_id=visit.facility_id, created_by=doctor.id)
        other_visit = await seed_visit(
            db, facility_id=visit.facility_id, patient_id=other_patient.id, created_by=doctor.id,
        )
        await service.admit_patient(
            db, visit_id=other_visit.id, ward_id=ward.id, bed_id=occupied_bed.id, created_by=doctor.id,
        )

        with pytest.raises(service.BedNotAvailable):
            await service.transfer_patient(
                db, admission=admission, to_ward_id=ward.id, to_bed_id=occupied_bed.id, moved_by=doctor.id,
            )

    async def test_transfer_of_non_admitted_admission_raises(self, db, seed, visit, ward, bed):
        """Uses a direct status flip rather than discharge_patient() --
        that function isn't in this PR (see admissions/service.py
        module docstring). Admission.status='discharged' is exactly
        the precondition transfer_patient() checks, so this still
        exercises the real guard without depending on discharge."""
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        admission.status = "discharged"
        await db.flush()

        to_ward = await seed_ward(db, facility_id=visit.facility_id, name="Ward 2")
        to_bed = await seed_bed(db, ward_id=to_ward.id, bed_number="1")

        with pytest.raises(service.AdmissionNotActive):
            await service.transfer_patient(
                db, admission=admission, to_ward_id=to_ward.id, to_bed_id=to_bed.id, moved_by=doctor.id,
            )


class TestDischargePatient:
    @pytest.mark.usefixtures("outbox_on")
    async def test_discharge_frees_bed_and_fires_notifications_and_fhir_stub(
        self, db, seed, visit, ward, bed,
    ):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        discharge = await service.discharge_patient(
            db, admission=admission, discharge_type="discharged", created_by=doctor.id,
            discharge_summary="Recovered well.", acknowledge_incomplete_checklist=True,
        )
        assert discharge.discharge_type == "discharged"

        await db.refresh(admission)
        assert admission.status == "discharged"

        await db.refresh(bed)
        # Discharge hands the bed to housekeeping (0104); it is vacant only once cleaned.
        assert bed.status == "cleaning"

        notif_result = await db.execute(
            select(DischargeNotification).where(DischargeNotification.discharge_id == discharge.id)
        )
        targets = {n.target_module for n in notif_result.scalars().all()}
        assert targets == {"pharmacy", "billing", "nursing", "lab", "radiology", "patient"}

        outbox_result = await db.execute(
            select(OutboxEvent).where(OutboxEvent.event_type == "discharge_summary_bundle_built")
        )
        assert outbox_result.scalars().first() is not None

        fhir_result = await db.execute(
            select(FhirBundleTransaction).where(FhirBundleTransaction.patient_id == admission.patient_id)
        )
        txn = fhir_result.scalars().first()
        assert txn is not None
        assert txn.gateway_response_status == "stub_not_sent"

        log = await _last_audit_log(db, discharge.id)
        assert log.action == "discharge"
        assert log.resource_type == "discharges"

    async def test_discharge_transferred_without_destination_raises_before_db_constraint(
        self, db, seed, visit, ward, bed,
    ):
        """Mirrors ck_discharges_transfer_destination (0034), but must be
        caught in the service so the API returns a clean 422 instead of a
        raw IntegrityError -- see service.py's TransferDestinationRequired
        docstring."""
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        with pytest.raises(service.TransferDestinationRequired):
            await service.discharge_patient(
                db, admission=admission, discharge_type="transferred", created_by=doctor.id,
            )

    async def test_discharge_of_non_admitted_admission_raises(self, db, seed, visit, ward, bed):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        await service.discharge_patient(
            db, admission=admission, discharge_type="discharged", created_by=doctor.id,
            acknowledge_incomplete_checklist=True,
        )
        with pytest.raises(service.AdmissionNotActive):
            await service.discharge_patient(
                db, admission=admission, discharge_type="discharged", created_by=doctor.id,
            )


class TestWardRules:
    """QA 16 Oct 2026: discharge with the checklist 1 of 6 and a past
    follow-up date, the vitals item ticked with no vitals, a skip reason of
    "x", and a second admission for a patient already in a bed."""

    async def test_open_mandatory_items_stop_a_discharge_until_confirmed(self, db, seed, visit, ward, bed):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        with pytest.raises(service.DischargeRefused) as exc:
            await service.discharge_patient(
                db, admission=admission, discharge_type="discharged", created_by=doctor.id,
            )
        assert exc.value.code == "checklist_incomplete"
        assert "5 mandatory" in exc.value.message
        await service.discharge_patient(
            db, admission=admission, discharge_type="discharged", created_by=doctor.id,
            acknowledge_incomplete_checklist=True,
        )
        assert admission.status == "discharged"

    async def test_a_follow_up_before_the_discharge_is_refused(self, db, seed, visit, ward, bed):
        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        with pytest.raises(service.DischargeRefused) as exc:
            await service.discharge_patient(
                db, admission=admission, discharge_type="discharged", created_by=doctor.id,
                follow_up_date=(datetime.now(UTC) - timedelta(days=16)).date(),
                acknowledge_incomplete_checklist=True,
            )
        assert exc.value.code == "follow_up_in_past"

    async def test_vitals_item_needs_vitals_and_a_skip_needs_a_real_reason(self, db, seed, visit, ward, bed):
        from app.admissions.models import AdmissionChecklistTask

        _dept, _room, doctor = seed
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
        )
        tasks = {
            t.task_code: t
            for t in (
                await db.execute(select(AdmissionChecklistTask).where(AdmissionChecklistTask.admission_id == admission.id))
            ).scalars()
        }
        with pytest.raises(service.ChecklistTaskBlocked) as exc:
            await service.update_checklist_task(
                db, admission_id=admission.id, task_id=tasks["baseline_vitals"].id, status="completed",
                updated_by=doctor.id, facility_id=visit.facility_id,
            )
        assert exc.value.code == "vitals_not_recorded"
        with pytest.raises(service.ChecklistSkipReasonRequired):
            await service.update_checklist_task(
                db, admission_id=admission.id, task_id=tasks["id_wristband"].id, status="skipped",
                skipped_reason="x", updated_by=doctor.id, facility_id=visit.facility_id,
            )
        skipped = await service.update_checklist_task(
            db, admission_id=admission.id, task_id=tasks["id_wristband"].id, status="skipped",
            skipped_reason="Patient unconscious; identity confirmed by attendant", updated_by=doctor.id,
            facility_id=visit.facility_id,
        )
        assert skipped["completed_by"] == doctor.id and skipped["completed_at"] is not None

    async def test_a_patient_already_in_a_bed_is_not_admitted_twice(self, db, seed, visit, ward, bed):
        from app.admissions.models import Bed

        _dept, _room, doctor = seed
        await service.admit_patient(db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id)
        other_bed = Bed(id=uuid.uuid4(), ward_id=ward.id, bed_number="B-2", status="vacant")
        db.add(other_bed)
        await db.flush()
        with pytest.raises(service.AdmissionRefused) as exc:
            await service.admit_patient(
                db, visit_id=visit.id, ward_id=ward.id, bed_id=other_bed.id, created_by=doctor.id,
            )
        assert exc.value.code == "already_admitted"

    async def test_admittable_visits_are_found_by_name_and_hide_admitted_patients(self, db, seed, visit, ward, bed):
        from app.patients.models import Patient

        _dept, _room, doctor = seed
        patient = await db.get(Patient, visit.patient_id)
        found = await service.find_admittable_visits(db, facility_id=visit.facility_id, q=patient.full_name[:4])
        assert [row["visit_id"] for row in found] == [visit.id]
        patient.mobile = "+919811100003"
        await db.flush()
        by_mobile = await service.find_admittable_visits(db, facility_id=visit.facility_id, q="98111 00003")
        assert [row["visit_id"] for row in by_mobile] == [visit.id]
        await service.admit_patient(db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id)
        assert await service.find_admittable_visits(db, facility_id=visit.facility_id, q=patient.full_name[:4]) == []
        described = await service.describe_admissions(db, await service.list_admissions(db, facility_id=visit.facility_id))
        assert described[0]["patient_name"] == patient.full_name
        assert described[0]["bed_number"] == bed.bed_number


class TestClinicalTimes:
    """A datetime-local value sent without its zone was read as UTC, so a
    14:33 IST admission was stored 5½ hours in the future and a discharge
    could precede its admission (live, 9 Oct 2026)."""

    def test_a_time_without_a_zone_is_refused_not_guessed(self):
        from pydantic import ValidationError

        from app.admissions.schemas import AdmissionCreate, DischargeRequest

        ids = {"visit_id": uuid.uuid4(), "ward_id": uuid.uuid4(), "bed_id": uuid.uuid4()}
        with pytest.raises(ValidationError):
            AdmissionCreate(**ids, admitted_at="2026-10-09T14:33")
        with pytest.raises(ValidationError):
            DischargeRequest(discharge_type="discharged", discharged_at="2026-10-09T14:33")
        zoned = AdmissionCreate(**ids, admitted_at="2026-10-09T09:03:00Z")
        assert zoned.admitted_at.utcoffset() is not None

    def test_a_clinical_time_in_the_future_is_refused(self):
        from datetime import UTC, datetime, timedelta

        from pydantic import ValidationError

        from app.admissions.schemas import AdmissionCreate, DischargeRequest

        ids = {"visit_id": uuid.uuid4(), "ward_id": uuid.uuid4(), "bed_id": uuid.uuid4()}
        later = datetime.now(UTC) + timedelta(hours=5, minutes=30)
        with pytest.raises(ValidationError, match="future"):
            AdmissionCreate(**ids, admitted_at=later)
        with pytest.raises(ValidationError, match="future"):
            DischargeRequest(discharge_type="discharged", discharged_at=later)
        # A ward PC a minute ahead of the server is not a typo.
        AdmissionCreate(**ids, admitted_at=datetime.now(UTC) + timedelta(minutes=1))

    async def test_a_discharge_before_its_admission_is_refused(self, db, seed, visit, ward, bed):
        from datetime import UTC, datetime, timedelta

        _dept, _room, doctor = seed
        admitted = datetime.now(UTC) - timedelta(hours=1)
        admission = await service.admit_patient(
            db, visit_id=visit.id, ward_id=ward.id, bed_id=bed.id, created_by=doctor.id,
            admitted_at=admitted,
        )
        with pytest.raises(service.DischargeBeforeAdmission):
            await service.discharge_patient(
                db, admission=admission, discharge_type="discharged", created_by=doctor.id,
                discharge_summary="Synthetic.", discharged_at=admitted - timedelta(minutes=5),
            )
        await db.refresh(admission)
        assert admission.status == "admitted"
