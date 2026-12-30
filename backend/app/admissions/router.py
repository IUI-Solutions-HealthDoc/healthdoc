"""admissions module router — #216 (B3-W5-01): IPD admission and
transfers, discharge summary API + FHIR stub. Stacked on
b3-w5-01-pr2-admit-transfer, which covers admit/transfer only.

Mounted into the app under the "ipd" module name (see app/ipd/router.py) —
app.main's MODULES list gates on "ipd", not "admissions", so this router
is re-exported there rather than imported directly.

Role mapping (_IPD_ROLES) is a best guess -- doctor/nurse/admin -- same
"flag if wrong" caveat billing's router leaves for its own role mapping;
schema.md §7 doesn't name an explicit IPD role set.

Idempotency-Key: schema.md §4A.1 names patients/visits/orders/payments/
refunds/dispenses/tokens/procedures explicitly, not admissions -- not
enforcing it here, same "not confirmed, flag for review" stance billing's
own build-invoice endpoint takes for an unlisted resource.

NOTE: the original draft of this endpoint validated the transfer
response against a bespoke TransferOut schema requiring an
`admission_id` field that transfer_patient()'s return value (an
Admission) doesn't have -- Admission's own PK is `id`, not
`admission_id`; that field only makes sense on child rows like
Discharge. Fixed by reusing AdmissionOut, which already matches the
shape transfer_patient() actually returns.
"""
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import HTMLResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions import discharge_papers, schemas, service
from app.audit.context import AuditActor
from app.audit.deps import get_current_actor_dependency
from app.auth.deps import AuthUser, CurrentDbUser, require_roles
from app.common.db import get_db
from app.emergency.service import follow_doctors_decision
from app.orders.stopping import ENDED, stoppable_prescriptions
from app.users.models import Facility, User
from app.wards.scope import admission_filter, ensure_bed_in_scope, is_department_scoped, ward_filter

router = APIRouter(prefix="/admissions", tags=["admissions"])

_IPD_ROLES = ("doctor", "nurse", "admin", "hod")


# Module-liveness stub. Gated on `admin` for the same reason ot/, outbox/,
# blood_bank/, registration/ and security_audit/ already are: an
# unauthenticated endpoint on a health system is a finding regardless of
# payload, and the response still discloses which modules exist — useful
# reconnaissance, useless to a legitimate caller.
#
# Fourteen of these were still public after the WASA M4 pass closed five of
# them, so `make contract`-style module enumeration remained available to
# anyone who could reach the host. Nothing consumes them: no frontend call, no
# e2e script, no compose healthcheck (those probe Mongo and Redis directly),
# no Grafana panel.
@router.get("/ping", dependencies=[Depends(require_roles("admin"))])
async def ping() -> dict:
    return {"module": "admissions", "status": "ok"}


@router.post("", response_model=schemas.AdmissionOut, status_code=status.HTTP_201_CREATED)
async def create_admission(
    body: schemas.AdmissionCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.AdmissionOut:
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    await ensure_bed_in_scope(db, current_db_user, body.ward_id, body.bed_id)
    try:
        admission = await service.admit_patient(
            db,
            visit_id=body.visit_id,
            ward_id=body.ward_id,
            bed_id=body.bed_id,
            created_by=actor_id,
            reason=body.reason,
            admitted_at=body.admitted_at,
            facility_id=current_db_user.facility_id,
        )
    except service.VisitNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Visit not found")
    except service.BedNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Bed not found")
    except service.WardNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Ward not found")
    except service.BedNotAvailable:
        raise HTTPException(status.HTTP_409_CONFLICT, "Bed is already occupied")
    except service.AdmissionRefused as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, {"code": exc.code, "message": exc.message}) from exc
    described = await service.describe_admissions(db, [admission])
    return schemas.AdmissionOut(**described[0])


@router.get(
    "/admittable-visits",
    response_model=list[schemas.AdmittableVisitOut],
    dependencies=[Depends(require_roles(*_IPD_ROLES))],
)
async def list_admittable_visits(
    current_db_user: CurrentDbUser,
    q: str = Query(..., min_length=2, max_length=80),
    db: AsyncSession = Depends(get_db),
) -> list[schemas.AdmittableVisitOut]:
    """Open visits of patients not already admitted, matched by UHID/THID/visit number/name."""
    rows = await service.find_admittable_visits(db, facility_id=current_db_user.facility_id, q=q)
    return [schemas.AdmittableVisitOut(**row) for row in rows]


@router.get(
    "",
    response_model=list[schemas.AdmissionOut],
    dependencies=[Depends(require_roles(*_IPD_ROLES))],
)
async def list_admissions(
    current_db_user: CurrentDbUser,
    admission_status: str | None = Query(default=None, alias="status"),
    db: AsyncSession = Depends(get_db),
) -> list[schemas.AdmissionOut]:
    rows = await service.list_admissions(
        db,
        facility_id=current_db_user.facility_id,
        admission_status=admission_status,
        ward_clause=admission_filter(current_db_user),
    )
    return [schemas.AdmissionOut(**row) for row in await service.describe_admissions(db, rows)]


@router.get(
    "/discharges",
    response_model=list[schemas.DischargeListItemOut],
    dependencies=[Depends(require_roles(*_IPD_ROLES))],
)
async def list_discharges(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
) -> list[schemas.DischargeListItemOut]:
    rows = await service.list_discharges(
        db,
        facility_id=current_db_user.facility_id,
        ward_clause=admission_filter(current_db_user),
    )
    return [
        schemas.DischargeListItemOut(
            **schemas.DischargeOut.model_validate(discharge).model_dump(),
            patient_name=name, patient_uhid=uhid, ward_name=ward, bed_number=bed,
        )
        for discharge, name, uhid, ward, bed in rows
    ]


# ---------------- HD-13: CLINICAL DISPOSITION ENDPOINTS ----------------

@router.post("/dispositions", response_model=schemas.ClinicalDispositionOut, status_code=status.HTTP_201_CREATED)
async def create_disposition(
    body: schemas.ClinicalDispositionCreate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.ClinicalDispositionOut:
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    try:
        disp = await service.create_clinical_disposition(
            db,
            facility_id=current_db_user.facility_id,
            patient_id=body.patient_id,
            visit_id=body.visit_id,
            encounter_id=body.encounter_id,
            disposition_type=body.disposition_type,
            priority=body.priority,
            recommended_ward_id=body.recommended_ward_id,
            recommended_department_id=body.recommended_department_id,
            reason=body.reason,
            notes=body.notes,
            created_by=actor_id,
        )
        await follow_doctors_decision(db, body.visit_id, actor_id=actor_id)
    except service.VisitNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Visit not found")
    except service.WardNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Ward not found")
    except service.DispositionInvalid as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, {"code": exc.code, "message": exc.message}
        ) from exc
    except service.DispositionConflict as exc:
        raise HTTPException(
            status.HTTP_409_CONFLICT, {"code": exc.code, "message": exc.message}
        ) from exc
    return schemas.ClinicalDispositionOut.model_validate(disp)


@router.get("/dispositions", response_model=list[schemas.ClinicalDispositionOut])
async def list_encounter_dispositions(
    encounter_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> list[schemas.ClinicalDispositionOut]:
    items = await service.list_encounter_dispositions(
        db, facility_id=current_db_user.facility_id, encounter_id=encounter_id
    )
    return [schemas.ClinicalDispositionOut.model_validate(item) for item in items]


@router.get("/to-admit", response_model=list[schemas.PendingAdmissionItemOut])
async def list_pending_admissions(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> list[schemas.PendingAdmissionItemOut]:
    items = await service.list_pending_admissions(
        db,
        facility_id=current_db_user.facility_id,
        ward_clause=ward_filter(current_db_user),
        department_id=current_db_user.department_id if is_department_scoped(current_db_user) else None,
    )
    return [schemas.PendingAdmissionItemOut.model_validate(item) for item in items]


@router.get("/to-discharge", response_model=list[schemas.PendingDischargeItemOut])
async def list_pending_discharges(
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> list[schemas.PendingDischargeItemOut]:
    items = await service.list_pending_discharges(
        db,
        facility_id=current_db_user.facility_id,
        ward_clause=admission_filter(current_db_user),
    )
    return [schemas.PendingDischargeItemOut.model_validate(item) for item in items]


@router.post("/dispositions/{disposition_id}/cancel", response_model=schemas.ClinicalDispositionOut)
async def cancel_disposition(
    disposition_id: uuid.UUID,
    body: schemas.ClinicalDispositionCancel,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.ClinicalDispositionOut:
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    try:
        disp = await service.cancel_clinical_disposition(
            db,
            disposition_id=disposition_id,
            reason=body.reason,
            updated_by=actor_id,
            facility_id=current_db_user.facility_id,
        )
    except service.ClinicalDispositionNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Clinical disposition not found")
    except service.DispositionInvalid as exc:
        raise HTTPException(
            status.HTTP_409_CONFLICT, {"code": exc.code, "message": exc.message}
        ) from exc
    return schemas.ClinicalDispositionOut.model_validate(disp)


@router.patch("/dispositions/{disposition_id}", response_model=schemas.ClinicalDispositionOut)
async def update_disposition(
    disposition_id: uuid.UUID,
    body: schemas.ClinicalDispositionUpdate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.ClinicalDispositionOut:
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    try:
        disp = await service.update_clinical_disposition(
            db,
            disposition_id=disposition_id,
            status=body.status,
            notes=body.notes,
            updated_by=actor_id,
            facility_id=current_db_user.facility_id,
        )
    except service.ClinicalDispositionNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Clinical disposition not found")
    except service.DispositionConflict as exc:
        raise HTTPException(
            status.HTTP_409_CONFLICT, {"code": exc.code, "message": exc.message}
        ) from exc
    return schemas.ClinicalDispositionOut.model_validate(disp)


@router.get("/{admission_id}", response_model=schemas.AdmissionOut)
async def get_admission(
    admission_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> schemas.AdmissionOut:
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    return schemas.AdmissionOut.model_validate(admission)


@router.post("/{admission_id}/transfer", response_model=schemas.AdmissionOut)
async def transfer_admission(
    admission_id: uuid.UUID,
    body: schemas.TransferRequest,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.AdmissionOut:
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    await ensure_bed_in_scope(db, current_db_user, body.to_ward_id, body.to_bed_id)
    try:
        admission = await service.transfer_patient(
            db, admission, to_ward_id=body.to_ward_id, to_bed_id=body.to_bed_id,
            moved_by=actor_id, reason=body.reason,
            facility_id=current_db_user.facility_id,
        )
    except service.WardNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Target ward not found")
    except service.BedNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Target bed not found")
    except service.BedNotAvailable:
        raise HTTPException(status.HTTP_409_CONFLICT, "Target bed is already occupied")
    except service.AdmissionRefused as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, {"code": exc.code, "message": exc.message}) from exc
    except service.AdmissionNotActive as e:
        raise HTTPException(status.HTTP_409_CONFLICT, f"Admission is not active (status={e.current_status})")
    return schemas.AdmissionOut.model_validate(admission)


@router.post("/{admission_id}/discharge", response_model=schemas.DischargeOut)
async def discharge_admission(
    admission_id: uuid.UUID,
    body: schemas.DischargeRequest,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.DischargeOut:
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    try:
        discharge = await service.discharge_patient(
            db, admission,
            discharge_type=body.discharge_type,
            created_by=actor_id,
            discharge_summary=body.discharge_summary,
            follow_up_date=body.follow_up_date,
            destination_facility_id=body.destination_facility_id,
            destination_facility_name=body.destination_facility_name,
            discharged_at=body.discharged_at,
            acknowledge_incomplete_checklist=body.acknowledge_incomplete_checklist,
            # A doctor who discharges has decided. Anyone else says so if none has.
            needs_doctor_decision="doctor" not in user.roles,
            acknowledge_no_doctor_decision=body.acknowledge_no_doctor_decision,
        )
    except service.DischargeRefused as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"code": exc.code, "message": exc.message}) from exc
    except service.AdmissionNotActive as e:
        raise HTTPException(status.HTTP_409_CONFLICT, f"Admission is not active (status={e.current_status})")
    except service.TransferDestinationRequired:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                             "destination_facility_id or destination_facility_name is required "
                             "when discharge_type is 'transferred'")
    except service.DischargeBeforeAdmission:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            {"code": "discharge_before_admission", "message": "The discharge time is before the admission time."},
        ) from None
    return schemas.DischargeOut.model_validate(discharge)


@router.get("/{admission_id}/discharge-check", response_model=schemas.DischargeCheckOut)
async def discharge_check(
    admission_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> schemas.DischargeCheckOut:
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    return schemas.DischargeCheckOut(
        doctor_decision_required="doctor" not in user.roles,
        doctor_decision=await discharge_papers.doctor_decision(db, admission),
        open_checklist_items=await discharge_papers.open_mandatory_items(db, admission.id),
        bill_status=await discharge_papers.bill_status(db, admission.visit_id),
    )


@router.get("/{admission_id}/discharge-summary/print", response_class=HTMLResponse)
async def print_discharge_summary(
    admission_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> HTMLResponse:
    try:
        chart = await service.get_admission_chart(
            db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
        )
    except service.AdmissionNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found") from None
    discharge = await service.get_discharge(db, admission_id)
    if discharge is None:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            {"code": "not_discharged", "message": "This patient has not been discharged yet."},
        )
    author = await db.get(User, discharge.created_by)
    return HTMLResponse(
        discharge_papers.summary_html(
            chart=chart, discharge=discharge,
            facility=await db.get(Facility, current_db_user.facility_id),
            prepared_by=author.full_name if author else None,
        )
    )


@router.get("/{admission_id}/discharge-summary", response_model=schemas.DischargeSummaryOut)
async def discharge_summary(
    admission_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> schemas.DischargeSummaryOut:
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    discharge = await service.get_discharge(db, admission_id)
    movements = await service.get_movements(db, admission_id)
    return schemas.DischargeSummaryOut(
        admission=schemas.AdmissionOut.model_validate(admission),
        discharge=schemas.DischargeOut.model_validate(discharge) if discharge else None,
        movements=[schemas.MovementOut.model_validate(m) for m in movements],
    )


# ---------------- HD-15: ADMISSION CHART ----------------

@router.get("/{admission_id}/chart", response_model=schemas.AdmissionChartOut)
async def get_admission_chart(
    admission_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> schemas.AdmissionChartOut:
    try:
        chart_data = await service.get_admission_chart(
            db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
        )
    except service.AdmissionNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    medicines = chart_data["medications"]
    can_stop = await stoppable_prescriptions(db, current_db_user, [m["prescription_id"] for m in medicines])
    for medicine in medicines:
        medicine["can_stop"] = medicine.pop("prescription_id") in can_stop and medicine["status"] not in ENDED
    return schemas.AdmissionChartOut.model_validate(chart_data)


# ---------------- HD-16: ADMISSION CHECKLIST ----------------

@router.get("/{admission_id}/checklist", response_model=list[schemas.AdmissionChecklistTaskOut])
async def get_admission_checklist(
    admission_id: uuid.UUID,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    _user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
) -> list[schemas.AdmissionChecklistTaskOut]:
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    try:
        tasks = await service.get_admission_checklist(
            db, admission_id, current_db_user.facility_id
        )
    except service.AdmissionNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    return [schemas.AdmissionChecklistTaskOut.model_validate(t) for t in tasks]


@router.patch("/{admission_id}/checklist/{task_id}", response_model=schemas.AdmissionChecklistTaskOut)
async def update_checklist_task(
    admission_id: uuid.UUID,
    task_id: uuid.UUID,
    body: schemas.AdmissionChecklistTaskUpdate,
    current_db_user: CurrentDbUser,
    db: AsyncSession = Depends(get_db),
    user: AuthUser = Depends(require_roles(*_IPD_ROLES)),
    _actor: AuditActor = Depends(get_current_actor_dependency),
) -> schemas.AdmissionChecklistTaskOut:
    admission = await service.get_admission(
        db, admission_id, current_db_user.facility_id, ward_clause=admission_filter(current_db_user)
    )
    if admission is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Admission not found")
    actor_id = await service.resolve_actor_user_id(
        db, keycloak_sub=getattr(user, "sub", None), fallback_id=getattr(user, "id", None)
    )
    try:
        updated_task = await service.update_checklist_task(
            db,
            admission_id=admission_id,
            task_id=task_id,
            status=body.status,
            skipped_reason=body.skipped_reason,
            notes=body.notes,
            updated_by=actor_id,
            facility_id=current_db_user.facility_id,
        )
    except service.ChecklistTaskNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Checklist task not found")
    except service.ChecklistSkipReasonRequired as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, {"code": "skip_reason_required", "message": str(exc)},
        ) from exc
    except service.ChecklistTaskBlocked as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"code": exc.code, "message": exc.message}) from exc
    return schemas.AdmissionChecklistTaskOut.model_validate(updated_task)
