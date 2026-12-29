"""Report figures from the December 2026 auditor and supervisor reports."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import pytest
import sqlalchemy as sa
from fastapi import HTTPException

from app.admissions.models import Bed, Ward
from app.audit.models import AuditLog
from app.common.patient_scope import facility_today
from app.opd.models import Visit
from app.ot.schemas import OtRecordCreate, OtScheduleCreate, WhoSafetyChecklistUpdate
from app.ot.service import complete_ot_case, create_ot_schedule, start_ot_case, update_who_checklist
from app.queue.service import create_roster_entry, update_roster_availability
from app.reports.models import KpiSnapshot
from app.reports.service import get_ed_census, produce_kpi_snapshots, refresh_recent_kpis
from app.users.models import User
from tests.test_hod_dashboard import _make_facility_and_department
from tests.test_suite_7_billing_kpi_ot_programs import _setup_suite_7_env

pytestmark = pytest.mark.asyncio


def _visit(facility, patient, staff, *, days_ago: int, visit_type: str, status: str) -> Visit:
    return Visit(
        id=uuid.uuid4(), visit_number=f"V-{uuid.uuid4().hex[:10]}", facility_id=facility.id,
        patient_id=patient.id, visit_type=visit_type, status=status, created_by=staff.id,
        visit_date=datetime.now(timezone.utc) - timedelta(days=days_ago),
    )


async def _days_stored(db, facility_id, code) -> dict:
    rows = (await db.execute(sa.select(KpiSnapshot.period_start, KpiSnapshot.value).where(
        KpiSnapshot.facility_id == facility_id, KpiSnapshot.kpi_code == code))).all()
    return dict(rows)


async def test_missed_days_are_filled_but_not_with_todays_beds(db):
    facility, staff, _, _, patient = await _setup_suite_7_env(db)
    ward = Ward(id=uuid.uuid4(), name="Ward", facility_id=facility.id)
    db.add(ward)
    db.add_all([
        Bed(id=uuid.uuid4(), ward_id=ward.id, bed_number="1", status="occupied"),
        _visit(facility, patient, staff, days_ago=5, visit_type="opd", status="completed"),
    ])
    await db.flush()

    await refresh_recent_kpis(db, backfill_days=7)

    today = await facility_today(db, facility.id)
    registrations = await _days_stored(db, facility.id, "OPD_REGISTRATIONS")
    assert set(registrations) == {today - timedelta(days=n) for n in range(7)}
    assert registrations[today - timedelta(days=5)] == 1
    # Beds are only known as they are now.
    assert set(await _days_stored(db, facility.id, "BED_OCCUPANCY_RATE")) == {today}


async def test_recalculating_an_ended_day_keeps_the_occupancy_stored_that_day(db):
    facility, *_ = await _setup_suite_7_env(db)
    yesterday = await facility_today(db, facility.id) - timedelta(days=1)
    db.add(KpiSnapshot(id=uuid.uuid4(), facility_id=facility.id, kpi_code="BED_OCCUPANCY_RATE",
                       period_start=yesterday, period_end=yesterday, value=Decimal("62.5")))
    await db.flush()

    await produce_kpi_snapshots(db, facility.id, yesterday, yesterday)

    assert await _days_stored(db, facility.id, "BED_OCCUPANCY_RATE") == {yesterday: Decimal("62.5")}


async def test_active_emergency_patients_include_those_who_came_before_today(db):
    facility, staff, _, _, patient = await _setup_suite_7_env(db)
    db.add_all([
        _visit(facility, patient, staff, days_ago=2, visit_type="emergency", status="in_service"),
        _visit(facility, patient, staff, days_ago=2, visit_type="emergency", status="closed"),
        _visit(facility, patient, staff, days_ago=0, visit_type="emergency", status="registered"),
    ])
    await db.flush()

    census = await get_ed_census(db, facility.id)

    assert census.total_emergency_today == 1
    assert census.active_patients == 2


async def _trail(db, facility_id, resource_type) -> list[AuditLog]:
    return list((await db.execute(
        sa.select(AuditLog).where(
            AuditLog.facility_id == facility_id, AuditLog.resource_type == resource_type)
    )).scalars())


async def test_theatre_work_reaches_the_audit_trail(db):
    facility, _, _, surgeon, patient = await _setup_suite_7_env(db)
    visit = _visit(facility, patient, surgeon, days_ago=0, visit_type="ipd", status="registered")
    db.add(visit)
    await db.flush()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    case = await create_ot_schedule(
        db, facility_id=facility.id, actor_user_id=surgeon.id,
        body=OtScheduleCreate(
            patient_id=patient.id, visit_id=visit.id, theatre_number="OT-1", procedure_name="Appendectomy",
            scheduled_start=now + timedelta(minutes=10), scheduled_end=now + timedelta(hours=1)),
    )
    scope = {"schedule_id": case.id, "facility_id": facility.id, "actor_user_id": surgeon.id}
    await update_who_checklist(db, **scope, body=WhoSafetyChecklistUpdate(
        sign_in_confirmed=True, time_out_confirmed=True, sign_out_confirmed=True))
    await start_ot_case(db, **scope)
    await complete_ot_case(db, **scope, body=OtRecordCreate(
        started_at=now - timedelta(minutes=40), ended_at=now - timedelta(minutes=10),
        surgeon_user_id=surgeon.id, procedure_performed="Appendectomy", sponge_needle_count_correct=True))

    trail = await _trail(db, facility.id, "ot_schedules")
    changed = [set(row.new_value) for row in trail]
    assert any("pre_op_checklist" in fields for fields in changed), "WHO checklist"
    assert {"in_progress", "completed"} <= {row.new_value.get("status") for row in trail}
    assert {row.user_id for row in trail} == {surgeon.id}
    assert {row.patient_id for row in trail} == {patient.id}
    assert len(await _trail(db, facility.id, "ot_records")) == 1


async def test_a_case_booked_for_another_day_cannot_be_started_today(db):
    facility, _, _, surgeon, patient = await _setup_suite_7_env(db)
    visit = _visit(facility, patient, surgeon, days_ago=0, visit_type="ipd", status="registered")
    db.add(visit)
    await db.flush()
    start = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(hours=26)
    case = await create_ot_schedule(
        db, facility_id=facility.id, actor_user_id=surgeon.id,
        body=OtScheduleCreate(
            patient_id=patient.id, visit_id=visit.id, theatre_number="OT-1", procedure_name="Appendectomy",
            scheduled_start=start, scheduled_end=start + timedelta(hours=1)),
    )
    scope = {"schedule_id": case.id, "facility_id": facility.id, "actor_user_id": surgeon.id}
    await update_who_checklist(db, **scope, body=WhoSafetyChecklistUpdate(
        sign_in_confirmed=True, time_out_confirmed=True, sign_out_confirmed=False))
    with pytest.raises(HTTPException) as refused:
        await start_ot_case(db, **scope)
    assert refused.value.detail["code"] == "booked_for_a_later_day"


async def test_roster_changes_reach_the_audit_trail(db):
    facility_id, department_id = await _make_facility_and_department(db)
    doctor = User(
        id=uuid.uuid4(), keycloak_sub=f"doc-{uuid.uuid4()}", username=f"doc{uuid.uuid4().hex[:6]}",
        full_name="Dr. Roster", facility_id=facility_id, department_id=department_id)
    db.add(doctor)
    await db.flush()
    entry = await create_roster_entry(
        db, doctor.id, department_id, None, "evening", date(2026, 12, 31), facility_id, ["admin"], None)
    await update_roster_availability(db, entry.id, False, facility_id, ["admin"], None)

    trail = await _trail(db, facility_id, "rosters")
    assert sorted(row.action for row in trail) == ["create", "update"]
    update = next(row for row in trail if row.action == "update")
    assert (update.old_value["is_available"], update.new_value["is_available"]) == (True, False)
    assert update.new_value["staff"] == "Dr. Roster"
