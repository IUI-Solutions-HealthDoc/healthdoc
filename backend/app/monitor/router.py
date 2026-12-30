"""Control room for state and district officers (realm role `monitor`).

Like platform, this uses the JWT identity: an officer belongs to no hospital,
so has no users row. What the officer may see is the area granted in
monitor_scopes; with none, the board is refused rather than shown empty, so a
missing grant is never mistaken for a quiet district.
"""

from __future__ import annotations

import logging
import uuid
from datetime import date, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import write_audit_log
from app.auth.deps import AuthUser, require_roles
from app.common.db import get_db
from app.common.given_reason import given_reason
from app.common.idempotency import RequiredIdempotencyKey
from app.common.patient_scope import facility_timezone
from app.monitor import activity, analytics, operations, record_access, records, service

log = logging.getLogger(__name__)

router = APIRouter(prefix="/monitor", tags=["monitor"], dependencies=[Depends(require_roles("monitor"))])


class AreaOut(BaseModel):
    state_code: str
    district: str | None


class ThresholdsOut(BaseModel):
    bed_red_percent: int = service.BED_RED
    bed_amber_percent: int = service.BED_AMBER
    stock_red_items: int = service.STOCK_RED
    not_reporting_after_minutes: int = int(service.STALE_AFTER.total_seconds() // 60)


class FacilityRowOut(BaseModel):
    facility_id: uuid.UUID
    code: str
    name: str
    name_hi: str | None = None
    district: str | None
    block: str | None = None
    facility_type: str | None
    status: str
    reasons: list[str]
    #: Structured status reason codes/counts for client localization alongside prose reasons.
    reason_items: list[dict] = []
    captured_at: datetime | None
    opd_today: int | None
    queue_waiting: int | None
    emergency_open: int | None
    admitted_now: int | None
    beds_total: int | None
    bed_occupancy_percent: int | None
    lab_pending: int | None
    stock_below_reorder: int | None
    batches_expiring_30d: int | None
    staff_rostered_today: int | None
    equipment_down: int | None
    critical_equipment_down: int | None
    #: The facility publishes a public pharmacy-stock page, so the board can show its QR.
    publish_pharmacy_stock: bool = False
    #: Today's digital-adoption counts (registrations, abha_linked, scan_share,
    #: prescriptions, abdm_records); None when the facility is not reporting.
    adoption: dict[str, int] | None = None
    #: Maternal care counts (active_pregnancies, high_risk, anc_visits_today, deliveries_today).
    mch: dict[str, int] | None = None


class TotalsOut(BaseModel):
    facilities: int
    reporting: int
    red: int
    amber: int
    green: int
    grey: int
    opd_today: int
    emergency_open: int
    admitted_now: int
    beds_total: int
    stock_below_reorder: int
    equipment_down: int
    adoption: dict[str, int] = {}
    mch: dict[str, int] = {}


class BoardOut(BaseModel):
    areas: list[AreaOut]
    districts: list[str]
    generated_at: datetime
    thresholds: ThresholdsOut
    totals: TotalsOut
    facilities: list[FacilityRowOut]


def _row(facility, pulse, *, now: datetime) -> FacilityRowOut:
    status, reasons, reason_items = service.status_details_of(pulse, now=now)
    counts = {
        name: getattr(pulse, name) if pulse is not None else None
        for name in (
            "opd_today", "queue_waiting", "emergency_open", "admitted_now", "beds_total",
            "lab_pending", "stock_below_reorder", "batches_expiring_30d", "staff_rostered_today",
            "equipment_down", "critical_equipment_down",
        )
    }
    return FacilityRowOut(
        facility_id=facility.id,
        code=facility.code,
        name=facility.name,
        name_hi=getattr(facility, "name_hi", None),
        district=facility.district,
        block=getattr(facility, "block", None),
        facility_type=facility.facility_type,
        publish_pharmacy_stock=bool(getattr(facility, "publish_pharmacy_stock", False)),
        status=status,
        reasons=reasons,
        reason_items=reason_items,
        captured_at=pulse.captured_at if pulse is not None else None,
        bed_occupancy_percent=service.occupancy_percent(pulse) if pulse is not None else None,
        adoption=(pulse.detail or {}).get("adoption") if pulse is not None and status != "grey" else None,
        mch=(pulse.detail or {}).get("mch") if pulse is not None and status != "grey" else None,
        **counts,
    )


@router.get("/board", response_model=BoardOut)
async def get_board(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    district: str | None = Query(None, max_length=100),
) -> BoardOut:
    areas = await service.scope_for(db, user.sub)
    if not areas:
        raise HTTPException(
            403,
            {"code": "monitor_scope_missing", "message": "No state or district has been granted to this account."},
        )
    now = service.utcnow()
    everything = await service.board(db, areas, now=now)
    shown = (
        [(f, p) for f, p in everything if (f.district or "").strip().lower() == district.strip().lower()]
        if district
        else everything
    )
    rows = [_row(f, p, now=now) for f, p in shown]
    # Who looked at what, without any patient data: the board holds none.
    log.info(
        "monitor board read",
        extra={"monitor_sub": user.sub, "district": district, "facilities": len(rows)},
    )
    reporting = [r for r in rows if r.status != "grey"]
    return BoardOut(
        areas=[AreaOut(state_code=a.state_code, district=a.district) for a in areas],
        districts=sorted({(f.district or "").strip() for f, _ in everything if f.district}),
        generated_at=now,
        thresholds=ThresholdsOut(),
        totals=TotalsOut(
            facilities=len(rows),
            reporting=len(reporting),
            red=sum(r.status == "red" for r in rows),
            amber=sum(r.status == "amber" for r in rows),
            green=sum(r.status == "green" for r in rows),
            grey=sum(r.status == "grey" for r in rows),
            opd_today=sum(r.opd_today or 0 for r in reporting),
            emergency_open=sum(r.emergency_open or 0 for r in reporting),
            admitted_now=sum(r.admitted_now or 0 for r in reporting),
            beds_total=sum(r.beds_total or 0 for r in reporting),
            stock_below_reorder=sum(r.stock_below_reorder or 0 for r in reporting),
            equipment_down=sum(r.equipment_down or 0 for r in reporting),
            adoption={
                key: sum((r.adoption or {}).get(key, 0) for r in reporting)
                for key in ("registrations", "abha_linked", "scan_share", "prescriptions", "abdm_records")
            },
            mch={
                key: sum((r.mch or {}).get(key, 0) for r in reporting)
                for key in ("active_pregnancies", "high_risk", "anc_visits_today", "deliveries_today")
            },
        ),
        facilities=rows,
    )


class WardOut(BaseModel):
    ward: str
    department: str | None
    beds: int
    occupied: int
    free: int
    cleaning: int = 0  # figures captured before it was counted have no such key
    maintenance: int


class StockShortOut(BaseModel):
    item: str
    strength: str | None
    available: str
    reorder_level: str


class ExpiringOut(BaseModel):
    item: str
    batch: str
    expiry: str
    quantity: str


class StaffOut(BaseModel):
    name: str
    designation: str | None
    department: str | None
    shift: str | None
    active_today: bool
    waiting: int


class EquipmentDownOut(BaseModel):
    name: str
    category: str
    location: str | None
    critical: bool
    status: str
    since: str
    reason: str | None


class FacilityDetailOut(BaseModel):
    facility: FacilityRowOut
    equipment: list[EquipmentDownOut]
    #: Total registered non-retired machines (distinguishes 0 machines from all working).
    equipment_total: int | None = None
    staff: list[StaffOut]
    wards: list[WardOut]
    stock_short: list[StockShortOut]
    expiring: list[ExpiringOut]
    list_limit: int = service.DETAIL_LIMIT


@router.get("/facilities/{facility_id}", response_model=FacilityDetailOut)
async def get_facility_detail(
    facility_id: uuid.UUID,
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
) -> FacilityDetailOut:
    areas = await service.scope_for(db, user.sub)
    _scope_or_403(areas)
    found = await service.facility_in_scope(db, areas, facility_id)
    if found is None:
        raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    facility, pulse = found
    now = service.utcnow()
    detail = pulse.detail if pulse is not None and service.status_of(pulse, now=now)[0] != "grey" else {}
    log.info("monitor facility read", extra={"monitor_sub": user.sub, "facility_id": str(facility.id)})
    return FacilityDetailOut(
        facility=_row(facility, pulse, now=now),
        equipment=detail.get("equipment", []),
        equipment_total=detail.get("equipment_total"),
        staff=detail.get("staff", []),
        wards=detail.get("wards", []),
        stock_short=detail.get("stock_short", []),
        expiring=detail.get("expiring", []),
    )


class TrendOut(BaseModel):
    district: str | None
    icd_version: str
    icd_code: str
    title: str | None
    #: A number, or "<5" when fewer patients than that: never a small exact count.
    this_week: str
    last_week: str
    spike: bool


class TrendsOut(BaseModel):
    week_ending: str
    small_cell_below: int = service.SMALL_CELL
    spike_ratio: int = service.SPIKE_RATIO
    spike_min: int = service.SPIKE_MIN
    spike_rule: str = f"this week ≥ {service.SPIKE_RATIO}× last week and ≥ {service.SPIKE_MIN} patients"
    trends: list[TrendOut]


def _cell(n: int) -> str:
    return f"<{service.SMALL_CELL}" if 0 < n < service.SMALL_CELL else str(n)


@router.get("/trends", response_model=TrendsOut)
async def get_disease_trends(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    district: str | None = Query(None, max_length=100),
) -> TrendsOut:
    areas = await service.scope_for(db, user.sub)
    if not areas:
        raise HTTPException(
            403,
            {"code": "monitor_scope_missing", "message": "No state or district has been granted to this account."},
        )
    # Weeks are reckoned in IST, the business day every HealthDoc facility uses.
    today = service.utcnow().astimezone(service.IST).date()
    trends = await service.disease_trends(db, areas, today=today, district=district)
    log.info("monitor trends read", extra={"monitor_sub": user.sub, "district": district})
    return TrendsOut(
        week_ending=today.isoformat(),
        trends=[
            TrendOut(
                district=t.district, icd_version=t.icd_version, icd_code=t.icd_code, title=t.title,
                this_week=_cell(t.this_week), last_week=_cell(t.last_week),
                # A spike is only flagged on a count large enough to show.
                spike=t.spike,
            )
            for t in trends
        ],
    )


class ActivityEventOut(BaseModel):
    at: datetime
    kind: str
    patient: str
    detail: str
    staff: str | None


class ActivityOut(BaseModel):
    facility_id: uuid.UUID
    facility_name: str
    day: str
    first_patient: str | None
    first_at: datetime | None
    last_patient: str | None
    last_at: datetime | None
    patients: int
    counts: dict[str, int]
    truncated: bool
    events: list[ActivityEventOut]
    privacy_note: str = (
        "Patients are shown as day codes, the same for one patient all day at this facility. "
        "Names are not shown. This view is recorded in the facility's audit log."
    )


@router.get("/facilities/{facility_id}/activity", response_model=ActivityOut)
async def get_facility_activity(
    facility_id: uuid.UUID,
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    day: date | None = Query(None, description="Facility-local date; default today"),
) -> ActivityOut:
    areas = await service.scope_for(db, user.sub)
    _scope_or_403(areas)
    found = await service.facility_in_scope(db, areas, facility_id)
    if found is None:
        raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    facility, _pulse = found
    tz = await facility_timezone(db, facility.id)
    today = service.utcnow().astimezone(tz).date()
    day = day or today
    if day > today or day < today - timedelta(days=activity.MAX_DAYS_BACK):
        raise HTTPException(
            422, {"code": "day_out_of_range", "message": f"Choose a day within the last {activity.MAX_DAYS_BACK} days"}
        )
    events, truncated = await activity.day_trail(db, facility.id, day)
    # The officer has no users row; the subject and day go in the audit entry
    # so the facility can see who looked at its day, and when.
    await write_audit_log(
        db, facility_id=facility.id, action="read", resource_type="monitor_activity", role="monitor",
        new_value={"monitor_sub": user.sub, "monitor_username": user.username, "day": day.isoformat(),
                   "events": len(events)},
    )
    counts: dict[str, int] = {}
    for event in events:
        counts[event.kind] = counts.get(event.kind, 0) + 1
    return ActivityOut(
        facility_id=facility.id, facility_name=facility.name, day=day.isoformat(),
        first_patient=events[0].patient if events else None,
        first_at=events[0].at if events else None,
        last_patient=events[-1].patient if events else None,
        last_at=events[-1].at if events else None,
        patients=len({e.patient for e in events}),
        counts=counts, truncated=truncated,
        events=[ActivityEventOut(**e.__dict__) for e in events],
    )


# ------------------------------------------------------------------ analytics


class AnalyticsOut(BaseModel):
    start: date
    end: date
    small_cell_below: int = service.SMALL_CELL
    totals: dict
    daily: list[dict]
    facilities: list[dict]
    wards: list[dict]
    top_diagnoses: list[dict]
    age_sex: list[dict]
    departments: list[dict]
    pharmacy: dict


@router.get("/analytics", response_model=AnalyticsOut)
async def get_analytics(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    days: int = Query(90, ge=7, le=analytics.MAX_DAYS),
    district: str | None = Query(None, max_length=100),
    facility_id: uuid.UUID | None = None,
) -> AnalyticsOut:
    """Daily trends, per-facility comparison, diagnoses, demographics and
    pharmacy for the officer's area. Aggregates only; small cells withheld."""
    areas = await service.scope_for(db, user.sub)
    if not areas:
        raise HTTPException(
            403,
            {"code": "monitor_scope_missing", "message": "No state or district has been granted to this account."},
        )
    if facility_id is not None:
        # 404, never 403, for a facility outside the grant.
        if await service.facility_in_scope(db, areas, facility_id) is None:
            raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    today = service.utcnow().astimezone(service.IST).date()
    result = await analytics.analytics(db, areas, today=today, days=days, district=district, facility_id=facility_id)
    log.info("monitor analytics read", extra={"monitor_sub": user.sub, "district": district, "days": days})
    return AnalyticsOut(
        start=result.start, end=result.end, totals=result.totals, daily=result.daily,
        facilities=result.facilities, wards=result.wards, top_diagnoses=result.top_diagnoses,
        age_sex=result.age_sex, departments=result.departments, pharmacy=result.pharmacy,
    )


# ------------------------------------------------------------------ operations


class OperationsOut(BaseModel):
    start: date
    end: date
    today: dict
    doctors: list[dict]
    attendance_daily: list[dict]
    timings: dict


@router.get("/operations", response_model=OperationsOut)
async def get_operations(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    days: int = Query(90, ge=7, le=analytics.MAX_DAYS),
    district: str | None = Query(None, max_length=100),
    facility_id: uuid.UUID | None = None,
) -> OperationsOut:
    """Doctors' attendance against the roster, and patient waiting,
    consultation and stay times, for the officer's area."""
    areas = await service.scope_for(db, user.sub)
    if not areas:
        raise HTTPException(
            403,
            {"code": "monitor_scope_missing", "message": "No state or district has been granted to this account."},
        )
    if facility_id is not None:
        # 404, never 403, for a facility outside the grant.
        if await service.facility_in_scope(db, areas, facility_id) is None:
            raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    now = service.utcnow()
    today = now.astimezone(service.IST).date()
    result = await operations.operations(
        db, areas, today=today, days=days, district=district, facility_id=facility_id, now=now
    )
    log.info("monitor operations read", extra={"monitor_sub": user.sub, "district": district, "days": days})
    return OperationsOut(
        start=result.start, end=result.end, today=result.today, doctors=result.doctors,
        attendance_daily=result.attendance_daily, timings=result.timings,
    )


# ------------------------------------------------------------------ patient records, diagnostics, services


def _scope_or_403(areas):
    if not areas:
        raise HTTPException(
            403,
            {"code": "monitor_scope_missing", "message": "No state or district has been granted to this account."},
        )


async def _one_facility(
    db: AsyncSession, areas, facility_id: uuid.UUID | None, *, district: str | None = None
) -> tuple[object, dict[uuid.UUID, str]]:
    """The facility asked for, or the only one in the area/district; returns (facility, in_area)."""
    in_area = await records.facilities_in_area(db, areas, district, None)
    if facility_id is not None:
        found = await service.facility_in_scope(db, areas, facility_id)
        if found is None:
            raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
        if not in_area and district:
            in_area = await records.facilities_in_area(db, areas, None, None)
        return found[0], in_area
    if len(in_area) != 1:
        raise HTTPException(422, {"code": "facility_required", "message": "Choose a facility"})
    found = await service.facility_in_scope(db, areas, next(iter(in_area)))
    return found[0], in_area


class FacilityChoiceOut(BaseModel):
    id: uuid.UUID
    facility_id: uuid.UUID
    name: str


class PatientRecordsOut(BaseModel):
    facility_id: uuid.UUID
    facility_name: str
    date_from: date
    date_to: date
    facilities: list[FacilityChoiceOut]
    doctors: list[dict]
    #: Over every visit in the range, whichever page is shown.
    summary: dict
    records: list[dict]
    total: int
    page: int
    page_size: int
    #: False on a control-room server whose database role cannot read patients:
    #: patients then appear as masked references.
    named: bool = True
    #: When the officer's access to these named records ends; None when masked.
    access_expires_at: datetime | None = None


class RecordAccessIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    facility_id: uuid.UUID
    reason: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=record_access.REASON_MIN,
                          max_length=record_access.REASON_MAX),
        AfterValidator(given_reason),
    ] = Field(description="Why this hospital's patient records are needed. Shown in its audit log.")


class RecordAccessOut(BaseModel):
    facility_id: uuid.UUID
    granted_at: datetime
    expires_at: datetime


@router.post("/records/access", response_model=RecordAccessOut)
async def open_patient_records(
    payload: RecordAccessIn,
    # Required like on every write, but nothing to store against it: while an
    # access is open, asking again returns that one and does not extend it.
    _key: RequiredIdempotencyKey,
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
) -> RecordAccessOut:
    """Open one hospital's named patient records for an hour, for a stated reason."""
    areas = await service.scope_for(db, user.sub)
    _scope_or_403(areas)
    if await service.facility_in_scope(db, areas, payload.facility_id) is None:
        raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    access = await record_access.open_access(
        db, sub=user.sub, username=user.username, facility_id=payload.facility_id,
        reason=payload.reason, now=service.utcnow(),
    )
    return RecordAccessOut(
        facility_id=access.facility_id, granted_at=access.granted_at, expires_at=access.expires_at,
    )


@router.get("/records", response_model=PatientRecordsOut)
async def get_patient_records(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    facility_id: uuid.UUID | None = None,
    district: Annotated[str | None, Query(max_length=100)] = None,
    date_from: Annotated[date | None, Query()] = None,
    date_to: Annotated[date | None, Query()] = None,
    doctor_user_id: uuid.UUID | None = None,
    q: Annotated[str | None, Query(max_length=100)] = None,
    page: Annotated[int, Query(ge=1, le=10_000)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = records.RECORDS_PAGE_SIZE,
) -> PatientRecordsOut:
    """Each patient's visit: times, doctor, diagnosis, medicines and dispensing,
    lab results and imaging reports. Read only; needs a reason given for this
    hospital within the last hour; every read is audited."""
    areas = await service.scope_for(db, user.sub)
    _scope_or_403(areas)
    facility, in_area = await _one_facility(db, areas, facility_id, district=district)
    access = None
    if await records.can_read_patient_names(db):
        access = await record_access.active(db, sub=user.sub, facility_id=facility.id, now=service.utcnow())
        if access is None:
            raise HTTPException(403, {
                "code": "record_access_reason_required",
                "message": "Give a reason to open this hospital's patient records",
            })
    tz = await facility_timezone(db, facility.id)
    today = service.utcnow().astimezone(tz).date()
    date_to = date_to or today
    date_from = date_from or date_to
    if date_from > date_to:
        raise HTTPException(422, {"code": "bad_range", "message": "From date must be on or before To date"})
    if date_to > today or date_from > today:
        raise HTTPException(422, {"code": "bad_range", "message": "Choose a range that ends today or earlier"})
    if (date_to - date_from).days >= records.MAX_RECORD_DAYS:
        raise HTTPException(422, {"code": "range_too_long", "message": f"At most {records.MAX_RECORD_DAYS} days at a time"})
    result = await records.patient_records(
        db, facility.id, day_from=date_from, day_to=date_to, doctor_user_id=doctor_user_id, query=q, tz=tz,
        page=page, page_size=page_size,
    )
    await write_audit_log(
        db, facility_id=facility.id, action="read", resource_type="monitor_patient_records", role="monitor",
        new_value={"monitor_sub": user.sub, "monitor_username": user.username, "date_from": date_from.isoformat(),
                   "date_to": date_to.isoformat(), "doctor_user_id": str(doctor_user_id) if doctor_user_id else None,
                   "search": bool(q), "page": page, "records": len(result["records"])},
    )
    return PatientRecordsOut(
        facility_id=facility.id, facility_name=facility.name, date_from=date_from, date_to=date_to,
        access_expires_at=access.expires_at if access is not None else None,
        facilities=[FacilityChoiceOut(id=i, facility_id=i, name=n) for i, n in in_area.items()], **result,
    )


class DiagnosticsOut(BaseModel):
    start: date
    end: date
    totals: dict
    by_category: dict
    by_modality: dict
    by_partner: dict
    top_tests: list[dict]
    facilities: list[dict]
    daily: list[dict]
    turnaround: dict


@router.get("/diagnostics", response_model=DiagnosticsOut)
async def get_diagnostics(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    days: int = Query(30, ge=1, le=records.MAX_DIAGNOSTIC_DAYS),
    district: str | None = Query(None, max_length=100),
    facility_id: uuid.UUID | None = None,
) -> DiagnosticsOut:
    """Pathology and imaging by category, in-house or outsourced, partner and turnaround."""
    areas = await service.scope_for(db, user.sub)
    _scope_or_403(areas)
    if facility_id is not None and await service.facility_in_scope(db, areas, facility_id) is None:
        raise HTTPException(404, {"code": "facility_not_found", "message": "Facility not found"})
    tz = await facility_timezone(db, facility_id) if facility_id is not None else service.IST
    today = service.utcnow().astimezone(tz).date()
    start = today - timedelta(days=days - 1)
    result = await records.diagnostics(
        db, await records.facilities_in_area(db, areas, district, facility_id), day_from=start, day_to=today,
    )
    log.info(
        "monitor diagnostics read",
        extra={"monitor_sub": user.sub, "district": district, "facility_id": str(facility_id) if facility_id else None, "days": days},
    )
    return DiagnosticsOut(start=start, end=today, **result)


class ServicesOut(BaseModel):
    facility_id: uuid.UUID
    facility_name: str
    facilities: list[FacilityChoiceOut]
    wards: list[dict]
    housekeeping: dict
    kitchen: dict
    laundry_last_7_days: dict
    equipment: list[dict]
    roster_today: list[dict]


@router.get("/services", response_model=ServicesOut)
async def get_services(
    user: AuthUser = Depends(require_roles("monitor")),
    db: AsyncSession = Depends(get_db),
    facility_id: uuid.UUID | None = None,
    district: Annotated[str | None, Query(max_length=100)] = None,
) -> ServicesOut:
    """Beds by ward, cleaning, kitchen, laundry, equipment and today's roster for one facility."""
    areas = await service.scope_for(db, user.sub)
    _scope_or_403(areas)
    facility, in_area = await _one_facility(db, areas, facility_id, district=district)
    tz = await facility_timezone(db, facility.id)
    now = service.utcnow()
    result = await records.services(db, facility.id, today=now.astimezone(tz).date(), now=now, tz=tz)
    log.info(
        "monitor services read",
        extra={"monitor_sub": user.sub, "facility_id": str(facility.id), "district": district},
    )
    return ServicesOut(
        facility_id=facility.id, facility_name=facility.name,
        facilities=[FacilityChoiceOut(id=i, facility_id=i, name=n) for i, n in in_area.items()], **result,
    )
