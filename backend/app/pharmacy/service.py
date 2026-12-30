from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from datetime import date as _date
from datetime import timedelta as _timedelta
from decimal import Decimal
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import func as sa_func
from sqlalchemy import bindparam, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import Ward
from app.allergies.service import AllergyConflict, check_prescription_item
from app.audit.service import write_audit_log
from app.common.enums import DispenseStatus, NotificationStatus
from app.common.redis import publish_event, stock_alert_channel
from app.departments.models import Department
from app.inventory.formulary import extract_brand_stem, infer_medicine_metadata
from app.inventory.models import InventoryBatch, InventoryItem, StockLedger, StockLocation
from app.common.patient_scope import facility_today, require_patient_scope
from app.orders.models import Prescription
from app.pharmacy.models import PharmacyDispense
from app.patients.models import Patient
from app.pharmacy.course import course_quantity
from app.pharmacy.interactions import DrugInteractionConflict, check_against_existing
from app.pharmacy.models import Indent, PharmacyReturn
from app.pharmacy.schemas import (
    AdjustmentApprovalRequest,
    AdjustmentCreate,
    AdjustmentListItem,
    AdjustmentListOut,
    AdjustmentOut,
    ApproverCandidateListOut,
    ApproverCandidateOut,
    BatchAllocation,
    BatchAvailability,
    DispenseCreate,
    DispenseItemCreate,
    DispenseItemOut,
    DispenseOut,
    ExpiringBatch,
    ExpiryTrackerResponse,
    GrnCreate,
    GrnItemOut,
    GrnListItem,
    GrnListLine,
    GrnListOut,
    GrnOut,
    GrnUpdate,
    GrnVerifyRequest,
    IndentApprovalRequest,
    IndentCreate,
    IndentItemOut,
    IndentListItem,
    IndentListLineItem,
    IndentListOut,
    IndentOut,
    MedicineAlternativeResult,
    MedicineAlternativesResponse,
    MedicineSearchResult,
    PatientDispensedItemListOut,
    PatientDispensedItemOut,
    DecidedSubstitutionOut,
    DecidedSubstitutionResponse,
    PendingSubstitutionOut,
    PendingSubstitutionResponse,
    PrescriptionDispenseHistoryItem,
    PrescriptionDispenseHistoryOut,
    PrescriptionQueueItem,
    PrescriptionQueueResponse,
    ReorderAlertItem,
    ReorderAlertsResponse,
    StockLocationListOut,
    StockLocationOut,
    SubstitutionApprovalRequest,
    SupplierListOut,
    SupplierOut,
    PharmacyReturnCreate,
    PharmacyReturnListOut,
    PharmacyReturnOut,
    ReturnWardOut,
    WardIssuedItemListOut,
    WardIssuedItemOut,
)
from app.pharmacy.schemas import PharmacyMisReport as _PharmacyMisReport
from app.users import directory

# ---------------------------------------------------------------------------
# Prescription queue
# ---------------------------------------------------------------------------

async def get_prescription_queue(
    db: AsyncSession,
    *,
    facility_id: UUID,
    department_id: UUID | None,
    status: str | None,
    page: int,
    page_size: int,
    q: str | None = None,
) -> PrescriptionQueueResponse:
    
    page_size = min(page_size, 100)  
    offset = (page - 1) * page_size

    where = ["pt.facility_id = :facility_id"]
    params: dict = {"facility_id": str(facility_id), "limit": page_size, "offset": offset}

    if department_id is not None:
        where.append("v.department_id = :department_id")
        params["department_id"] = str(department_id)

    if q and q.strip():
        where.append(
            "(pt.full_name ILIKE :q OR COALESCE(pt.uhid, '') ILIKE :q OR COALESCE(pt.thid, '') ILIKE :q)"
        )
        params["q"] = f"%{q.strip()}%"

    if status is not None:
        where.append("pd.status = :status")
        params["status"] = status
    elif status is None:
        # default view: exclude fully dispensed/cancelled prescriptions
        where.append("(pd.status IS NULL OR pd.status NOT IN ('dispensed', 'cancelled'))")
        # Nothing is left to hand out once every medicine on it was stopped.
        where.append(
            "EXISTS (SELECT 1 FROM prescription_items pi WHERE pi.prescription_id = p.id "
            "AND pi.status NOT IN ('cancelled', 'stopped'))"
        )

    where_clause = " AND ".join(where)

    count_sql = text(f"""
        SELECT count(*)
        FROM prescriptions p
        JOIN encounters e ON e.id = p.encounter_id
            JOIN visits v ON v.id = e.visit_id
        JOIN patients pt ON pt.id = p.patient_id
        LEFT JOIN LATERAL (
            SELECT status FROM pharmacy_dispenses
            WHERE prescription_id = p.id AND is_current
            LIMIT 1
        ) pd ON true
        WHERE {where_clause}
    """)
    total = (await db.execute(count_sql, params)).scalar_one()

    rows_sql = text(f"""
        SELECT
            p.id AS prescription_id,
            p.patient_id,
            pt.full_name AS patient_full_name,
            pt.uhid,
            pt.thid,
            e.visit_id,
            p.encounter_id,
            p.created_at AS prescribed_at,
            (SELECT count(*) FROM prescription_items pi WHERE pi.prescription_id = p.id
                AND pi.status NOT IN ('cancelled', 'stopped')) AS item_count,
            pd.status AS dispense_status
        FROM prescriptions p
        JOIN encounters e ON e.id = p.encounter_id
            JOIN visits v ON v.id = e.visit_id
        JOIN patients pt ON pt.id = p.patient_id
        LEFT JOIN LATERAL (
            SELECT status FROM pharmacy_dispenses
            WHERE prescription_id = p.id AND is_current
            LIMIT 1
        ) pd ON true
        WHERE {where_clause}
        ORDER BY p.created_at DESC
        LIMIT :limit OFFSET :offset
    """)
    rows = (await db.execute(rows_sql, params)).mappings().all()

    items = [PrescriptionQueueItem(**dict(row)) for row in rows]
    return PrescriptionQueueResponse(items=items, page=page, page_size=page_size, total=total)


# ---------------------------------------------------------------------------
# Medicine search & in-stock alternatives - FEFO batch ordering
# ---------------------------------------------------------------------------

def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


async def _fetch_fefo_batches(
    db: AsyncSession, *, item_ids: list[UUID], facility_id: UUID
) -> dict[UUID, list[BatchAvailability]]:
    if not item_ids:
        return {}
    batches_sql = text("""
        SELECT ib.item_id, ib.id AS batch_id, ib.batch_number, ib.expiry_date,
               (ib.quantity - ib.reserved_quantity) AS quantity,
               ib.stock_location_id, ib.issue_rate_mrp
        FROM inventory_batches ib
        JOIN stock_locations sl ON sl.id = ib.stock_location_id
        JOIN facilities fac ON fac.id = sl.facility_id
        WHERE ib.item_id = ANY(:item_ids)
          AND ib.quantity > ib.reserved_quantity
          AND sl.facility_id = :facility_id
          AND ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date
        ORDER BY ib.item_id, ib.expiry_date ASC
    """)
    batch_rows = (
        await db.execute(batches_sql, {"item_ids": item_ids, "facility_id": str(facility_id)})
    ).mappings().all()

    batches_by_item: dict[UUID, list[BatchAvailability]] = {}
    for b in batch_rows:
        batches_by_item.setdefault(b["item_id"], []).append(
            BatchAvailability(
                batch_id=b["batch_id"],
                batch_number=b["batch_number"],
                expiry_date=b["expiry_date"].isoformat(),
                quantity=b["quantity"],
                stock_location_id=b["stock_location_id"],
                issue_rate_mrp=b["issue_rate_mrp"],
            )
        )
    return batches_by_item


async def search_medicines(
    db: AsyncSession,
    *,
    q: str,
    facility_id: UUID,
    limit: int = 20,
    in_stock_only: bool = False,
) -> list[MedicineSearchResult]:
    """Trigram/prefix search over medicine names, each with its FEFO-ordered
    (earliest expiry first) in-stock batches at this facility's locations.
    """
    stock_filter = (
        """
          AND EXISTS (
              SELECT 1
              FROM inventory_batches ib
              JOIN stock_locations sl ON sl.id = ib.stock_location_id
              JOIN facilities fac ON fac.id = sl.facility_id
              WHERE ib.item_id = ii.id
                AND sl.facility_id = :facility_id
                AND ib.quantity > ib.reserved_quantity
                AND ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date
          )
        """
        if in_stock_only
        else ""
    )
    items_sql = text(f"""
        -- ingredient_code is the key app/allergies/service.check_prescription_item
        -- matches on. Without it in this response the prescribing screen has
        -- nothing to pass to the allergy pre-check, so every item comes back
        -- 'uncheckable' — a missing column reading as a missing allergy check.
        SELECT ii.id, ii.name, ii.generic_name, ii.ingredient_code, ii.strength,
               ii.form, ii.is_controlled_drug, ii.reorder_level
        FROM inventory_items ii
        WHERE ii.item_type = 'medicine'
          AND ii.is_active
          AND (ii.name ILIKE :pattern ESCAPE '\\' OR ii.generic_name ILIKE :pattern ESCAPE '\\')
          {stock_filter}
        ORDER BY ii.name
        LIMIT :limit
    """)
    escaped = _escape_like(q.strip())
    params: dict[str, object] = {"pattern": f"%{escaped}%", "limit": limit}
    if in_stock_only:
        params["facility_id"] = str(facility_id)
    item_rows = (await db.execute(items_sql, params)).mappings().all()
    if not item_rows:
        return []

    batches_by_item = await _fetch_fefo_batches(
        db, item_ids=[row["id"] for row in item_rows], facility_id=facility_id
    )

    results = []
    for row in item_rows:
        item_batches = batches_by_item.get(row["id"], [])
        results.append(
            MedicineSearchResult(
                item_id=row["id"],
                name=row["name"],
                generic_name=row["generic_name"],
                ingredient_code=row["ingredient_code"],
                strength=row["strength"],
                form=row["form"],
                is_controlled_drug=row["is_controlled_drug"],
                reorder_level=row["reorder_level"] or Decimal("0"),
                total_available_quantity=sum(
                    (b.quantity for b in item_batches), Decimal("0")
                ),
                batches=item_batches,
            )
        )
    return results


async def list_medicine_alternatives(
    db: AsyncSession,
    *,
    item_id: UUID,
    facility_id: UUID,
    limit: int = 10,
) -> MedicineAlternativesResponse:
    """Return in-stock alternative medicines at this facility for a given medicine.

    Tier 1 (`same_ingredient`): exact same active ingredient_code or generic_name.
    Tier 2 (`same_therapeutic_class`): strict WHO ATC 5-char chemical subgroup
    (e.g. `A10AE` long-acting insulins never cross-match `A10AB` fast-acting
    insulins; `B01AC` antiplatelets never cross-match `B01AB` heparins).
    Only items with non-expired stock on hand (> 0) at `facility_id` are returned.
    """
    src = (
        await db.execute(
            text("""
                SELECT id, name, generic_name, ingredient_code, strength, form
                FROM inventory_items
                WHERE id = :item_id
                  AND item_type = 'medicine'
                  AND is_active
            """),
            {"item_id": str(item_id)},
        )
    ).mappings().first()
    if src is None:
        raise HTTPException(404, {"code": "medicine_not_found", "message": "Medicine not found"})

    src_ing = (src["ingredient_code"] or "").strip().upper() or None
    src_gen = (src["generic_name"] or "").strip().lower() or None
    if not src_ing and not src_gen:
        inferred_gen, _inferred_strength, inferred_ing = infer_medicine_metadata(src["name"])
        src_ing = inferred_ing.strip().upper() if inferred_ing else None
        src_gen = inferred_gen.strip().lower() if inferred_gen else None
    atc5 = src_ing[:5] if src_ing and len(src_ing) >= 5 else None
    src_stem = extract_brand_stem(src["name"])

    if not src_ing and not src_gen and not src_stem:
        return MedicineAlternativesResponse(source_item_id=item_id, items=[])

    async def _query_candidates(atc_prefix: str | None):
        clauses = []
        params: dict[str, object] = {
            "item_id": str(item_id),
            "facility_id": str(facility_id),
        }
        if src_ing:
            clauses.append("UPPER(TRIM(ii.ingredient_code)) = :src_ing")
            params["src_ing"] = src_ing
        if src_gen:
            clauses.append("LOWER(TRIM(ii.generic_name)) = :src_gen")
            params["src_gen"] = src_gen
        if atc_prefix:
            clauses.append("UPPER(TRIM(ii.ingredient_code)) LIKE :atc_like ESCAPE '\\'")
            params["atc_like"] = f"{_escape_like(atc_prefix)}%"
        if not clauses:
            return []
        where_match = " OR ".join(clauses)
        sql = text(f"""
            SELECT ii.id, ii.name, ii.generic_name, ii.ingredient_code, ii.strength,
                   ii.form, ii.is_controlled_drug, ii.reorder_level
            FROM inventory_items ii
            WHERE ii.item_type = 'medicine'
              AND ii.is_active
              AND ii.id <> :item_id
              AND ({where_match})
              AND EXISTS (
                  SELECT 1
                  FROM inventory_batches ib
                  JOIN stock_locations sl ON sl.id = ib.stock_location_id
                  JOIN facilities fac ON fac.id = sl.facility_id
                  WHERE ib.item_id = ii.id
                    AND sl.facility_id = :facility_id
                    AND ib.quantity > ib.reserved_quantity
                    AND ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date
              )
        """)
        return (await db.execute(sql, params)).mappings().all()

    async def _query_brand_stem_candidates():
        if not src_stem:
            return []
        sql = text("""
            SELECT ii.id, ii.name, ii.generic_name, ii.ingredient_code, ii.strength,
                   ii.form, ii.is_controlled_drug, ii.reorder_level
            FROM inventory_items ii
            WHERE ii.item_type = 'medicine'
              AND ii.is_active
              AND ii.id <> :item_id
              AND ii.name ILIKE :stem_like ESCAPE '\\'
              AND EXISTS (
                  SELECT 1
                  FROM inventory_batches ib
                  JOIN stock_locations sl ON sl.id = ib.stock_location_id
                  JOIN facilities fac ON fac.id = sl.facility_id
                  WHERE ib.item_id = ii.id
                    AND sl.facility_id = :facility_id
                    AND ib.quantity > ib.reserved_quantity
                    AND ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date
              )
        """)
        rows = (
            await db.execute(
                sql,
                {
                    "item_id": str(item_id),
                    "facility_id": str(facility_id),
                    "stem_like": f"%{_escape_like(src_stem)}%",
                },
            )
        ).mappings().all()
        return [r for r in rows if extract_brand_stem(r["name"]) == src_stem]

    candidate_rows = await _query_candidates(atc5)
    matched_by_brand_stem = False
    if not candidate_rows and src_stem:
        candidate_rows = await _query_brand_stem_candidates()
        matched_by_brand_stem = bool(candidate_rows)

    if not candidate_rows:
        return MedicineAlternativesResponse(source_item_id=item_id, items=[])

    batches_by_item = await _fetch_fefo_batches(
        db, item_ids=[row["id"] for row in candidate_rows], facility_id=facility_id
    )

    alternatives: list[MedicineAlternativeResult] = []
    for row in candidate_rows:
        item_batches = batches_by_item.get(row["id"], [])
        total_qty = sum((b.quantity for b in item_batches), Decimal("0"))
        if total_qty <= Decimal("0"):
            continue
        row_ing = (row["ingredient_code"] or "").strip().upper() or None
        row_gen = (row["generic_name"] or "").strip().lower() or None
        is_same_ingredient = bool(
            matched_by_brand_stem
            or (src_ing and row_ing and row_ing == src_ing)
            or (src_gen and row_gen and row_gen == src_gen)
        )
        alternatives.append(
            MedicineAlternativeResult(
                item_id=row["id"],
                name=row["name"],
                generic_name=row["generic_name"],
                ingredient_code=row["ingredient_code"],
                strength=row["strength"],
                form=row["form"],
                is_controlled_drug=row["is_controlled_drug"],
                reorder_level=row["reorder_level"] or Decimal("0"),
                total_available_quantity=total_qty,
                batches=item_batches,
                match_reason="same_ingredient" if is_same_ingredient else "same_therapeutic_class",
            )
        )

    alternatives.sort(
        key=lambda item: (
            0 if item.match_reason == "same_ingredient" else 1,
            0 if src["form"] and item.form == src["form"] else 1,
            -item.total_available_quantity,
            item.name.lower(),
        )
    )
    return MedicineAlternativesResponse(source_item_id=item_id, items=alternatives[:limit])


# Dispense creation 
 

class BatchAllocationResult:
    """Internal - one (batch, quantity) slice picked during FEFO allocation."""
    __slots__ = ("batch_id", "batch_number", "expiry_date", "quantity")

    def __init__(self, batch_id, batch_number, expiry_date, quantity):
        self.batch_id = batch_id
        self.batch_number = batch_number
        self.expiry_date = expiry_date
        self.quantity = quantity


async def _fefo_allocate(
    db: AsyncSession, *, item_id: UUID, facility_id: UUID, quantity_needed: Decimal
) -> tuple[list[BatchAllocationResult], Decimal]:
    
   
    candidates_sql = text("""
        SELECT ib.id, ib.batch_number, ib.expiry_date,
               (ib.quantity - ib.reserved_quantity) AS quantity
        FROM inventory_batches ib
        JOIN stock_locations sl ON sl.id = ib.stock_location_id
        JOIN facilities fac ON fac.id = sl.facility_id
        WHERE ib.item_id = :item_id
          AND ib.quantity > ib.reserved_quantity
          AND sl.facility_id = :facility_id
          AND ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date
        ORDER BY ib.expiry_date ASC
        FOR UPDATE OF ib
    """)
    candidates = (
        await db.execute(candidates_sql, {"item_id": str(item_id), "facility_id": str(facility_id)})
    ).mappings().all()

    allocations: list[BatchAllocationResult] = []
    remaining = quantity_needed
    for batch in candidates:
        if remaining <= 0:
            break
        take = min(remaining, batch["quantity"])
        allocations.append(
            BatchAllocationResult(
                batch_id=batch["id"],
                batch_number=batch["batch_number"],
                expiry_date=batch["expiry_date"],
                quantity=take,
            )
        )
        remaining -= take

    return allocations, remaining


async def _resolve_medicine_item_id(db: AsyncSession, prescription_item_id: UUID) -> UUID:
    
    row = (
        await db.execute(
            text("SELECT medicine_item_id FROM prescription_items WHERE id = :id"),
            {"id": str(prescription_item_id)},
        )
    ).mappings().first()
    if row is None or row["medicine_item_id"] is None:
        raise HTTPException(
            status_code=404,
            detail=f"prescription_item {prescription_item_id} not found or has no linked medicine",
        )
    return row["medicine_item_id"]


async def _write_notification(
    db: AsyncSession, *, recipient_user_id: UUID, notification_type: str,
    title: str, body: str, reference_type: str, reference_id: str,
    facility_id: UUID,
) -> None:
    """Log a notification-worthy event to notification_history.

    notification_history has no per-recipient/title/body/status columns of
    its own (event_type, payload JSONB, department_id, created_at) - those
    fields are carried inside payload instead of being column-mapped 1:1.
    """
    try:
        await db.execute(
            text("""
                INSERT INTO notification_history
                    (id, event_type, payload, facility_id)
                VALUES
                    (:id, :event_type, CAST(:payload AS jsonb), :facility_id)
            """),
            {
                "id": str(uuid4()),
                "event_type": notification_type,
                "facility_id": str(facility_id),
                "payload": json.dumps({
                    "recipient_user_id": str(recipient_user_id),
                    "title": title,
                    "body": body,
                    "status": NotificationStatus.QUEUED,
                    "reference_type": reference_type,
                    "reference_id": reference_id,
                }),
            },
        )
    except Exception:
        logging.getLogger(__name__).exception(
            "Failed to write notification_history row for %s (recipient=%s, reference=%s/%s)",
            notification_type, recipient_user_id, reference_type, reference_id,
        )

async def _notify_substitution_stakeholders(
    db: AsyncSession, *, prescription_id: UUID, title: str, body: str, reference_id: str,
) -> None:
    
    row = (
    await db.execute(
        text("""
            SELECT e.provider_user_id AS doctor_id,
                   e.facility_id AS facility_id
            FROM prescriptions p
            JOIN encounters e ON e.id = p.encounter_id
            WHERE p.id = :id
        """),
        {"id": str(prescription_id)},
    )
).mappings().first()
    if row is None:
        return

    if row.get("doctor_id"):
        await _write_notification(
            db, recipient_user_id=row["doctor_id"], notification_type="pharmacy_substitution",
            title=title, body=body, reference_type="pharmacy_dispense_items",
            reference_id=reference_id, facility_id=row["facility_id"],
        )


async def _publish_low_stock_alerts(
    db: AsyncSession, *, facility_id: UUID, plan: list[dict]
) -> None:
    batch_ids: set[str] = set()
    for p in plan:
        for alloc in p.get("allocations", []):
            batch_ids.add(str(alloc.batch_id))
    if not batch_ids:
        return

    rows = (
        await db.execute(
            text("""
                SELECT ii.id AS item_id, ii.name, ii.reorder_level,
                       COALESCE(SUM(ib2.quantity), 0) AS total_remaining
                FROM inventory_items ii
                JOIN inventory_batches ib2 ON ib2.item_id = ii.id
                JOIN stock_locations sl2 ON sl2.id = ib2.stock_location_id
                WHERE ii.id IN (
                    SELECT DISTINCT ib.item_id FROM inventory_batches ib
                    WHERE ib.id = ANY(:batch_ids)
                ) AND sl2.facility_id = :facility_id
                GROUP BY ii.id, ii.name, ii.reorder_level
            """),
            {"batch_ids": list(batch_ids), "facility_id": str(facility_id)},
        )
    ).mappings().all()
    for r in rows:
        if r["total_remaining"] > r["reorder_level"]:
            continue
        event_type = "low_stock" if r["total_remaining"] > 0 else "out_of_stock"
        payload = {
            "item_id": str(r["item_id"]),
            "item_name": r["name"],
            "total_remaining": str(r["total_remaining"]),
            "reorder_level": str(r["reorder_level"]),
        }
        await db.execute(
            text("""
                INSERT INTO notification_history
                    (id, event_type, payload, department_id, facility_id, created_at)
                SELECT uuid_generate_v4(), :event_type, CAST(:payload AS jsonb),
                       ii.owning_department_id, :facility_id, now()
                FROM inventory_items ii WHERE ii.id = :item_id
            """),
            {"event_type": event_type, "payload": json.dumps(payload),
             "item_id": str(r["item_id"]), "facility_id": str(facility_id)},
        )
        await publish_event(stock_alert_channel(facility_id), event_type, payload)


_MIN_QUANTITY_REASON = 10


def _check_course_limit(item: DispenseItemCreate, course: Decimal, *, controlled: bool) -> None:
    """Refuse more than the course unless someone says why.

    A reason is enough for an ordinary medicine, because sealed strips do not
    match every course. Nothing justifies it for a controlled drug.
    """
    if item.quantity_dispensed <= course:
        return
    reason = (item.quantity_override_reason or "").strip()
    if not controlled and len(reason) >= _MIN_QUANTITY_REASON:
        return
    detail = {
        "code": "controlled_exceeds_course" if controlled else "exceeds_course",
        "prescription_item_id": str(item.prescription_item_id),
        "course": str(course),
        "requested": str(item.quantity_dispensed),
        "message": f"The prescribed course is {course} and {item.quantity_dispensed} was requested. "
        + (
            "A controlled drug cannot be dispensed beyond the prescribed course."
            if controlled
            else "Reduce the quantity, or give a reason of at least "
            f"{_MIN_QUANTITY_REASON} characters."
        ),
    }
    raise HTTPException(status_code=422, detail=detail)


async def _require_witness(
    db: AsyncSession,
    payload: DispenseCreate,
    *,
    facility_id: UUID,
    dispenser_id: UUID,
) -> str:
    """The witness's name, once they are known to be a different colleague.

    This was a free-text box marked optional and checked only on the screen, so
    morphine could leave on one person's word. An account can be checked; a
    typed name cannot.
    """
    if not payload.controlled_drug_verified:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "controlled_verification_required",
                "message": "Confirm the patient's identity and the controlled drug register entry "
                "before dispensing.",
            },
        )
    name = None
    if payload.controlled_drug_witness_id not in (None, dispenser_id):
        witness = (
            await db.execute(
                text(
                    "SELECT full_name, keycloak_sub FROM users "
                    "WHERE id = :id AND facility_id = :facility_id AND is_active"
                ),
                {"id": str(payload.controlled_drug_witness_id), "facility_id": str(facility_id)},
            )
        ).first()
        if witness is not None and witness.keycloak_sub in await directory.controlled_drug_witness_subs():
            name = witness.full_name
    if name is None:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "controlled_witness_required",
                "message": "Choose a doctor, nurse, pharmacist or manager of this hospital, other than "
                "yourself, who witnessed this controlled drug being dispensed.",
            },
        )
    return name


async def create_dispense(
    db: AsyncSession,
    payload: DispenseCreate,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> DispenseOut:
    
    presc_row = (
        await db.execute(
            text("""
                SELECT p.id, p.patient_id, p.encounter_id, e.visit_id
                FROM prescriptions p
                LEFT JOIN encounters e ON e.id = p.encounter_id
                WHERE p.id = :id AND p.facility_id = :facility_id
            """),
            {"id": str(payload.prescription_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if presc_row is None:
        raise HTTPException(status_code=404, detail="Prescription not found")

    # Lock the prescription row upfront so concurrent dispenses are serialized
    # before checking prior dispensed quantities and version numbers.
    await db.execute(
        text("SELECT id FROM prescriptions WHERE id = :id FOR UPDATE"),
        {"id": str(payload.prescription_id)},
    )

    current_dispense_row = (
        await db.execute(
            text("""
                SELECT status
                FROM pharmacy_dispenses
                WHERE prescription_id = :id AND is_current
                LIMIT 1
            """),
            {"id": str(payload.prescription_id)},
        )
    ).mappings().first()
    if current_dispense_row is not None and current_dispense_row["status"] in (
        DispenseStatus.DISPENSED,
        DispenseStatus.CANCELLED,
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "prescription_already_dispensed",
                "message": "This prescription has already been fully dispensed or cancelled.",
            },
        )

    # Load all active dispensable items on the prescription and cumulative prior
    # dispense state across all versions so partial dispenses stay open and
    # already-fulfilled items cannot be double-dispensed.
    active_presc_item_rows = (
        await db.execute(
            text("""
                SELECT id
                FROM prescription_items
                WHERE prescription_id = :id
                  AND status NOT IN ('cancelled', 'stopped')
                  AND medicine_item_id IS NOT NULL
            """),
            {"id": str(payload.prescription_id)},
        )
    ).mappings().all()
    all_active_presc_item_ids: set[UUID] = {
        r["id"] if isinstance(r["id"], UUID) else UUID(str(r["id"]))
        for r in active_presc_item_rows
    }

    prior_rows = (
        await db.execute(
            text("""
                SELECT pdi.prescription_item_id,
                       pdi.quantity_prescribed,
                       pdi.quantity_dispensed,
                       pdi.approval_status
                FROM pharmacy_dispense_items pdi
                JOIN pharmacy_dispenses pd ON pd.id = pdi.dispense_id
                WHERE pd.prescription_id = :id
                  AND pd.status <> 'cancelled'
            """),
            {"id": str(payload.prescription_id)},
        )
    ).mappings().all()
    prior_by_item: dict[UUID, dict[str, object]] = {}
    for pr in prior_rows:
        pid = (
            pr["prescription_item_id"]
            if isinstance(pr["prescription_item_id"], UUID)
            else UUID(str(pr["prescription_item_id"]))
        )
        agg = prior_by_item.setdefault(
            pid,
            {
                "prescribed": Decimal("0"),
                "dispensed": Decimal("0"),
                "pending_sub": False,
            },
        )
        if pr["approval_status"] != "rejected":
            agg["prescribed"] = max(
                agg["prescribed"],  # type: ignore[type-var]
                pr["quantity_prescribed"] or Decimal("0"),
            )
            agg["dispensed"] = agg["dispensed"] + (pr["quantity_dispensed"] or Decimal("0"))  # type: ignore[operator]
        if pr["approval_status"] == "pending":
            agg["pending_sub"] = True

    seen_payload_item_ids: set[UUID] = set()
    for item in payload.items:
        if item.prescription_item_id in seen_payload_item_ids:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "duplicate_prescription_item",
                    "prescription_item_id": str(item.prescription_item_id),
                    "message": "Duplicate prescription item in the same dispense request.",
                },
            )
        seen_payload_item_ids.add(item.prescription_item_id)
        prior = prior_by_item.get(item.prescription_item_id)
        if prior:
            if prior["pending_sub"]:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "substitution_pending",
                        "prescription_item_id": str(item.prescription_item_id),
                        "message": "A substitution request is already pending doctor approval for this medicine.",
                    },
                )
            prior_disp = prior["dispensed"]  # type: ignore[assignment]
            prior_presc = prior["prescribed"]  # type: ignore[assignment]
            if prior_disp > Decimal("0"):  # type: ignore[operator]
                remaining = prior_presc - prior_disp  # type: ignore[operator]
                if remaining <= Decimal("0"):
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "item_already_dispensed",
                            "prescription_item_id": str(item.prescription_item_id),
                            "message": "This medicine has already been dispensed for this prescription.",
                        },
                    )
                if item.quantity_dispensed > remaining:
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "code": "over_dispense",
                            "prescription_item_id": str(item.prescription_item_id),
                            "remaining": str(remaining),
                            "requested": str(item.quantity_dispensed),
                            "message": (
                                f"Requested quantity ({item.quantity_dispensed}) exceeds "
                                f"remaining undispensed balance ({remaining})."
                            ),
                        },
                    )

    _checked_ingredient_codes: list[str] = []
    prescribed_item_ids: dict[UUID, UUID] = {}
    controlled_items_dispensed: list[str] = []
    #: What each medicine still needs before this supply, where that is known.
    still_due: dict[UUID, Decimal] = {}
    for item in payload.items:
        prescribed_row = (
            await db.execute(
                text("""
                    SELECT pi.medicine_item_id, pi.dosage, pi.frequency, pi.duration_days,
                           pi.status, pi.medicine_name, ii.form, ii.strength, ii.ingredient_code, ii.name AS item_name,
                           COALESCE(ii.is_controlled_drug, false) AS is_controlled_drug
                    FROM prescription_items pi
                    LEFT JOIN inventory_items ii ON ii.id = pi.medicine_item_id
                    WHERE pi.id = :item_id AND pi.prescription_id = :prescription_id
                """),
                {
                    "item_id": str(item.prescription_item_id),
                    "prescription_id": str(payload.prescription_id),
                },
            )
        ).mappings().first()
        if prescribed_row is None or prescribed_row["medicine_item_id"] is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "prescription_item_mismatch",
                    "prescription_item_id": str(item.prescription_item_id),
                },
            )
        if prescribed_row["status"] in ("cancelled", "stopped"):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "medicine_stopped",
                    "prescription_item_id": str(item.prescription_item_id),
                    "message": f"{prescribed_row['medicine_name']} was stopped by the doctor and "
                    "can't be handed out.",
                },
            )
        prescribed_item_ids[item.prescription_item_id] = prescribed_row["medicine_item_id"]
        supplied = prescribed_row
        ingredient_code = prescribed_row["ingredient_code"]
        if item.substitute_item_id is not None:
            if item.substitute_item_id == prescribed_row["medicine_item_id"]:
                raise HTTPException(
                    status_code=422,
                    detail={"code": "substitute_matches_prescribed_item"},
                )
            substitute_row = (
                await db.execute(
                    text("""
                        SELECT ingredient_code, form, strength, name AS item_name,
                               COALESCE(is_controlled_drug, false) AS is_controlled_drug
                        FROM inventory_items
                        WHERE id = :id AND item_type = 'medicine' AND is_active
                    """),
                    {"id": str(item.substitute_item_id)},
                )
            ).mappings().first()
            if substitute_row is None:
                raise HTTPException(status_code=404, detail="Substitute medicine not found")
            ingredient_code = substitute_row["ingredient_code"]
            supplied = substitute_row

        # What leaves the shelf decides both checks: a substitute can be a
        # controlled drug, or a strength that needs a different count.
        controlled = supplied["is_controlled_drug"]
        if controlled:
            controlled_items_dispensed.append(supplied["item_name"])
        course = course_quantity(
            form=supplied["form"],
            strength=supplied["strength"],
            dosage=prescribed_row["dosage"],
            frequency=prescribed_row["frequency"],
            duration_days=prescribed_row["duration_days"],
        )
        # After the first supply the remaining-balance check above is the limit.
        prior = prior_by_item.get(item.prescription_item_id)
        if prior and prior["dispensed"]:
            still_due[item.prescription_item_id] = prior["prescribed"] - prior["dispensed"]  # type: ignore[operator]
        elif course is not None:
            _check_course_limit(item, course, controlled=controlled)
            still_due[item.prescription_item_id] = course

        try:
            await check_prescription_item(
                db,
                patient_id=presc_row["patient_id"],
                ingredient_code=ingredient_code,
                override_reason=item.allergy_override_reason,
            )
        except AllergyConflict as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "allergy_conflict",
                    "prescription_item_id": str(item.prescription_item_id),
                    "substance": exc.allergy.substance_text,
                    "severity": exc.allergy.severity,
                    "absolute": exc.absolute,
                    "reaction": exc.allergy.reaction,
                },
            ) from exc

        try:
            await check_against_existing(
                db,
                new_ingredient_code=ingredient_code,
                existing_ingredient_codes=_checked_ingredient_codes,
                override_reason=item.interaction_override_reason,
            )
        except DrugInteractionConflict as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "drug_interaction_conflict",
                    "prescription_item_id": str(item.prescription_item_id),
                    "ingredient_a": exc.interaction.ingredient_code_a,
                    "ingredient_b": exc.interaction.ingredient_code_b,
                    "severity": exc.interaction.severity,
                    "absolute": exc.absolute,
                    "description": exc.interaction.description,
                },
            ) from exc

        if ingredient_code is not None:
            _checked_ingredient_codes.append(ingredient_code)

    witness_name = None
    if controlled_items_dispensed:
        witness_name = await _require_witness(
            db, payload, facility_id=facility_id, dispenser_id=current_user_id
        )

    plan: list[dict] = []
    # Track quantity already claimed against each explicitly-pinned batch_id
    # within THIS request, before hitting the DB again. Two items pointing at
    # the same batch_id would otherwise each check against the batch's raw
    # DB quantity independently, both pass, and the combined UPDATE later
    # drives quantity negative -- caught only by ck_inventory_batches_quantity
    # as a raw constraint error instead of a clean 422.
    reserved_by_batch: dict[str, Decimal] = {}

    for item in payload.items:
        if item.substitute_item_id is not None:
            plan.append({
                "kind": "substitution",
                "prescription_item_id": item.prescription_item_id,
                "requested_qty": item.quantity_dispensed,
                "fulfilled_qty": Decimal("0"),
                "allocations": [],
                "substitute_item_id": item.substitute_item_id,
                "substitute_reason": item.substitute_reason,
            })
            continue

        if item.batch_id is not None:
            
            batch = (
                await db.execute(
                    text("""
                        SELECT ib.id, ib.batch_number, ib.expiry_date,
                               (ib.quantity - ib.reserved_quantity) AS quantity,
                               ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date AS not_expired
                        FROM inventory_batches ib
                        JOIN stock_locations sl ON sl.id = ib.stock_location_id
                        JOIN facilities fac ON fac.id = sl.facility_id
                        WHERE ib.id = :id
                          AND ib.item_id = :medicine_item_id
                          AND sl.facility_id = :facility_id
                        FOR UPDATE OF ib
                    """),
                    {
                        "id": str(item.batch_id),
                        "medicine_item_id": str(prescribed_item_ids[item.prescription_item_id]),
                        "facility_id": str(facility_id),
                    },
                )
            ).mappings().first()
            if batch is None:
                raise HTTPException(status_code=404, detail=f"Batch {item.batch_id} not found")
            if not batch["not_expired"]:
                if not (item.expiry_override and item.expiry_override_reason):
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "code": "batch_expired",
                            "batch_id": str(item.batch_id),
                            "expiry_date": batch["expiry_date"].isoformat(),
                        },
                    )
            already_reserved = reserved_by_batch.get(str(item.batch_id), Decimal("0"))
            available_now = batch["quantity"] - already_reserved

            if available_now < item.quantity_dispensed:
                if not payload.allow_partial:
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "code": "insufficient_stock", "batch_id": str(item.batch_id),
                            "available": str(available_now),
                            "requested": str(item.quantity_dispensed),
                        },
                    )
                allocated_qty = max(available_now, Decimal("0"))
                allocations = [BatchAllocationResult(
                    batch_id=batch["id"], batch_number=batch["batch_number"],
                    expiry_date=batch["expiry_date"], quantity=allocated_qty,
                )] if allocated_qty > 0 else []
            else:
                allocated_qty = item.quantity_dispensed
                allocations = [BatchAllocationResult(
                    batch_id=batch["id"], batch_number=batch["batch_number"],
                    expiry_date=batch["expiry_date"], quantity=allocated_qty,
                )]

            reserved_by_batch[str(item.batch_id)] = already_reserved + allocated_qty
        else:
            
            medicine_item_id = prescribed_item_ids[item.prescription_item_id]
            allocations, short = await _fefo_allocate(
                db, item_id=medicine_item_id, facility_id=facility_id,
                quantity_needed=item.quantity_dispensed,
            )
            if short > 0 and not payload.allow_partial:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "code": "insufficient_stock",
                        "prescription_item_id": str(item.prescription_item_id),
                        "requested": str(item.quantity_dispensed), "short_by": str(short),
                    },
                )

        fulfilled_qty = sum((a.quantity for a in allocations), Decimal("0"))
        plan.append({
            "kind": "normal",
            "prescription_item_id": item.prescription_item_id,
            # "Hand out part now" keeps the rest of the course open. Recording
            # only the smaller figure closed the prescription at once: 100 of
            # 400 capsules read as fully dispensed (29 Dec 2026).
            "requested_qty": (
                max(item.quantity_dispensed, still_due.get(item.prescription_item_id, Decimal("0")))
                if payload.allow_partial else item.quantity_dispensed
            ),
            "fulfilled_qty": fulfilled_qty,
            "allocations": allocations,
            "substitute_item_id": None,
            "substitute_reason": None,
            "expiry_override_by": (
                current_user_id if item.batch_id is not None and item.expiry_override else None
            ),
            "expiry_override_reason": (
                item.expiry_override_reason
                if item.batch_id is not None and item.expiry_override else None
            ),
        })

    # Prescription row was already locked with SELECT ... FOR UPDATE at the start
    # of create_dispense(), serialising every concurrent dispense for this
    # prescription. Two callers cannot both read the same MAX.
    next_version = (
        await db.execute(
            text("SELECT COALESCE(MAX(version), 0) + 1 FROM pharmacy_dispenses "  # pr-check: ignore — parent prescription row locked above
                 "WHERE prescription_id = :id"),
            {"id": str(payload.prescription_id)},
        )
    ).scalar_one()

    await db.execute(
        text("UPDATE pharmacy_dispenses SET is_current = false "
             "WHERE prescription_id = :id AND is_current"),
        {"id": str(payload.prescription_id)},
    )

    # Compute prescription-wide cumulative status across all active prescription
    # items (prior versions + current dispense) so dispensing only Med A of
    # [Med A, Med B] keeps the prescription in `partially_dispensed` and visible
    # in the pharmacy queue until every item is fulfilled.
    cumulative_by_item: dict[UUID, dict[str, object]] = {
        pid: {
            "prescribed": prior_by_item.get(pid, {}).get("prescribed", Decimal("0")),
            "dispensed": prior_by_item.get(pid, {}).get("dispensed", Decimal("0")),
            "pending_sub": bool(prior_by_item.get(pid, {}).get("pending_sub", False)),
        }
        for pid in (all_active_presc_item_ids | {p["prescription_item_id"] for p in plan})
    }
    for p in plan:
        pid = p["prescription_item_id"]
        entry = cumulative_by_item[pid]
        if p["kind"] == "substitution":
            entry["pending_sub"] = True
            entry["prescribed"] = max(entry["prescribed"], p["requested_qty"])  # type: ignore[type-var]
        else:
            entry["prescribed"] = max(entry["prescribed"], p["requested_qty"])  # type: ignore[type-var]
            entry["dispensed"] = entry["dispensed"] + p["fulfilled_qty"]  # type: ignore[operator]

    has_pending_substitution = any(bool(v["pending_sub"]) for v in cumulative_by_item.values())
    total_dispensed_all = sum((v["dispensed"] for v in cumulative_by_item.values()), Decimal("0"))  # type: ignore[misc]
    any_current_short = any(
        p["kind"] != "substitution" and p["fulfilled_qty"] < p["requested_qty"] for p in plan
    )
    all_items_fulfilled = bool(cumulative_by_item) and all(
        v["dispensed"] > Decimal("0") and v["dispensed"] >= v["prescribed"]  # type: ignore[operator]
        for v in cumulative_by_item.values()
    )

    if has_pending_substitution:
        overall_status = DispenseStatus.DOCTOR_APPROVAL_REQUIRED
    elif total_dispensed_all == Decimal("0"):
        overall_status = DispenseStatus.OUT_OF_STOCK
    elif any_current_short or not all_items_fulfilled:
        overall_status = DispenseStatus.PARTIALLY_DISPENSED
    else:
        overall_status = DispenseStatus.DISPENSED

    dispense_id = str(uuid4())
    resolved_visit_id = presc_row["visit_id"]
    await db.execute(
        text("""
            INSERT INTO pharmacy_dispenses
                (id, prescription_id, visit_id, status, dispensed_by, version, is_current)
            VALUES
                (:id, :prescription_id, :visit_id, :status, :dispensed_by, :version, true)
        """),
        {
            "id": dispense_id, "prescription_id": str(payload.prescription_id),
            "visit_id": str(resolved_visit_id) if resolved_visit_id else None,
            "status": overall_status, "dispensed_by": str(current_user_id),
            "version": next_version,
        },
    )

    items_out: list[DispenseItemOut] = []
    for p in plan:
        if p["kind"] == "substitution":
            item_row_id = str(uuid4())
            await db.execute(
                text("""
                    INSERT INTO pharmacy_dispense_items
                        (id, dispense_id, prescription_item_id, batch_id,
                         quantity_prescribed, quantity_dispensed, is_substitute,
                         substitute_item_id, substitute_reason, approval_status)
                    VALUES
                        (:id, :dispense_id, :prescription_item_id, NULL,
                         :quantity_prescribed, NULL, true,
                         :substitute_item_id, :substitute_reason, 'pending')
                """),
                {
                    "id": item_row_id, "dispense_id": dispense_id,
                    "prescription_item_id": str(p["prescription_item_id"]),
                    "quantity_prescribed": p["requested_qty"],
                    "substitute_item_id": str(p["substitute_item_id"]),
                    "substitute_reason": p["substitute_reason"],
                },
            )
            await _notify_substitution_stakeholders(
                db, prescription_id=payload.prescription_id,
                title="Medicine substitution needs your approval",
                body=(
                    f"Pharmacist requested substituting prescription item "
                    f"{p['prescription_item_id']} - reason: {p['substitute_reason'] or 'not given'}"
                ),
                reference_id=item_row_id,
            )
            items_out.append(DispenseItemOut(
                item_row_ids=[item_row_id],
                prescription_item_id=p["prescription_item_id"],
                quantity_prescribed=p["requested_qty"],
                quantity_dispensed=Decimal("0"),
                is_substitute=True,
                substitute_item_id=p["substitute_item_id"],
                substitute_reason=p["substitute_reason"],
                is_partial=True,
                approval_status="pending",
                batches=[],
            ))
            continue

        row_ids: list[UUID] = []
        batch_allocations_out: list[BatchAllocation] = []
        for alloc in p["allocations"]:
            item_row_id = str(uuid4())
            await db.execute(
                text("""
                    INSERT INTO pharmacy_dispense_items
                        (id, dispense_id, prescription_item_id, batch_id,
                         quantity_prescribed, quantity_dispensed, is_substitute,
                         substitute_reason, approval_status,
                         expiry_override_by, expiry_override_reason)
                    VALUES
                        (:id, :dispense_id, :prescription_item_id, :batch_id,
                         :quantity_prescribed, :quantity_dispensed, false, NULL,
                         'not_required', :expiry_override_by, :expiry_override_reason)
                """),
                {
                    "id": item_row_id, "dispense_id": dispense_id,
                    "prescription_item_id": str(p["prescription_item_id"]),
                    "batch_id": str(alloc.batch_id),
                    "quantity_prescribed": p["requested_qty"],
                    "quantity_dispensed": alloc.quantity,
                    "expiry_override_by": (
                        str(p["expiry_override_by"]) if p["expiry_override_by"] else None
                    ),
                    "expiry_override_reason": p["expiry_override_reason"],
                },
            )
            await db.execute(
                text("""
                    INSERT INTO stock_ledger
                        (id, item_id, batch_id, transaction_type, quantity,
                         reference_type, reference_id, performed_by)
                    SELECT :ledger_id, ib.item_id, ib.id, 'issue', :neg_qty,
                           'pharmacy_dispense', :dispense_id, :performed_by
                    FROM inventory_batches ib WHERE ib.id = :batch_id
                """),
                {
                    "ledger_id": str(uuid4()), "neg_qty": -alloc.quantity,
                    "dispense_id": dispense_id, "performed_by": str(current_user_id),
                    "batch_id": str(alloc.batch_id),
                },
            )
            row_ids.append(item_row_id)
            batch_allocations_out.append(BatchAllocation(
                batch_id=alloc.batch_id, batch_number=alloc.batch_number,
                quantity_from_batch=alloc.quantity,
                expiry_date=alloc.expiry_date.isoformat() if hasattr(alloc.expiry_date, "isoformat")
                else str(alloc.expiry_date),
            ))

        items_out.append(DispenseItemOut(
            item_row_ids=row_ids,
            prescription_item_id=p["prescription_item_id"],
            quantity_prescribed=p["requested_qty"],
            quantity_dispensed=p["fulfilled_qty"],
            is_substitute=False,
            substitute_item_id=None,
            substitute_reason=None,
            is_partial=p["fulfilled_qty"] < p["requested_qty"],
            approval_status="not_required",
            batches=batch_allocations_out,
        ))

    overrides = [
        {
            "prescription_item_id": str(i.prescription_item_id),
            "allergy_override_reason": i.allergy_override_reason,
            "interaction_override_reason": i.interaction_override_reason,
            "quantity_override_reason": i.quantity_override_reason,
        }
        for i in payload.items
        if i.allergy_override_reason or i.interaction_override_reason or i.quantity_override_reason
    ]

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="create",
        resource_type="pharmacy_dispenses", resource_id=UUID(dispense_id),
        patient_id=presc_row["patient_id"], visit_id=resolved_visit_id,
        new_value={
            "prescription_id": str(payload.prescription_id), "version": next_version,
            "status": overall_status,
            "overrides": overrides if overrides else None,
            "controlled_drugs": controlled_items_dispensed if controlled_items_dispensed else None,
            "controlled_drug_verified": payload.controlled_drug_verified if controlled_items_dispensed else None,
            "controlled_drug_witness": witness_name,
            "controlled_drug_witness_id": (
                str(payload.controlled_drug_witness_id) if witness_name else None
            ),
        },
    )
    if witness_name:
        # The dispenser names the witness and nobody countersigns, so put the
        # claim in the notice history that the HOD and admin read.
        await _write_notification(
            db, recipient_user_id=payload.controlled_drug_witness_id,
            notification_type="controlled_drug_witness",
            title="Controlled drug dispensed with a witness",
            body=f"{witness_name} was named as the witness for "
                 f"{', '.join(controlled_items_dispensed)}.",
            reference_type="pharmacy_dispenses", reference_id=dispense_id,
            facility_id=facility_id,
        )

    await _publish_low_stock_alerts(db, facility_id=facility_id, plan=plan)

    return DispenseOut(
        id=dispense_id, prescription_id=payload.prescription_id, visit_id=resolved_visit_id,
        status=overall_status, dispensed_by=current_user_id, version=next_version,
        is_current=True,
        created_at=(
            await db.execute(
                text("SELECT created_at FROM pharmacy_dispenses WHERE id = :id"),
                {"id": dispense_id},
            )
        ).scalar_one(),
        items=items_out,
    )


async def list_dispenses_for_prescription(
    db: AsyncSession,
    *,
    prescription_id: UUID,
    facility_id: UUID,
) -> PrescriptionDispenseHistoryOut:
    presc = (
        await db.execute(
            text("SELECT id FROM prescriptions WHERE id = :id AND facility_id = :facility_id"),
            {"id": str(prescription_id), "facility_id": str(facility_id)},
        )
    ).first()
    if presc is None:
        raise HTTPException(status_code=404, detail="Prescription not found")

    dispenses_rows = (
        await db.execute(
            text("""
                SELECT id, version, status, is_current, created_at
                FROM pharmacy_dispenses
                WHERE prescription_id = :id
                ORDER BY version ASC
            """),
            {"id": str(prescription_id)},
        )
    ).mappings().all()

    course_rows = (
        await db.execute(
            text("""
                SELECT pi.id, pi.dosage, pi.frequency, pi.duration_days, ii.form, ii.strength
                FROM prescription_items pi
                JOIN inventory_items ii ON ii.id = pi.medicine_item_id
                WHERE pi.prescription_id = :id
            """),
            {"id": str(prescription_id)},
        )
    ).mappings().all()
    course_by_item: dict[str, Decimal] = {}
    for line in course_rows:
        quantity = course_quantity(**{key: value for key, value in line.items() if key != "id"})
        if quantity is not None:
            course_by_item[str(line["id"])] = quantity

    dispensed_totals: dict[str, Decimal] = {}
    history: list[PrescriptionDispenseHistoryItem] = []

    for drow in dispenses_rows:
        item_rows = (
            await db.execute(
                text("""
                    SELECT pdi.id, pdi.prescription_item_id, pdi.batch_id,
                           pdi.quantity_prescribed, pdi.quantity_dispensed,
                           pdi.is_substitute, pdi.substitute_item_id,
                           pdi.substitute_reason, pdi.approval_status, pdi.rejection_reason,
                           ib.batch_number, ib.expiry_date
                    FROM pharmacy_dispense_items pdi
                    LEFT JOIN inventory_batches ib ON ib.id = pdi.batch_id
                    WHERE pdi.dispense_id = :dispense_id
                    ORDER BY pdi.created_at ASC
                """),
                {"dispense_id": str(drow["id"])},
            )
        ).mappings().all()

        grouped: dict[UUID, dict] = {}
        for r in item_rows:
            pid_key = r["prescription_item_id"]
            qty_disp = r["quantity_dispensed"] or Decimal("0")
            dispensed_totals[str(pid_key)] = dispensed_totals.get(str(pid_key), Decimal("0")) + qty_disp
            entry = grouped.setdefault(
                pid_key,
                {
                    "item_row_ids": [],
                    "prescription_item_id": pid_key,
                    "quantity_prescribed": r["quantity_prescribed"] or Decimal("0"),
                    "quantity_dispensed": Decimal("0"),
                    "is_substitute": bool(r["is_substitute"]),
                    "substitute_item_id": r["substitute_item_id"],
                    "substitute_reason": r["substitute_reason"],
                    "approval_status": r["approval_status"] or "not_required",
                    "rejection_reason": r["rejection_reason"],
                    "batches": [],
                },
            )
            entry["item_row_ids"].append(r["id"])
            entry["quantity_dispensed"] += qty_disp
            if r["batch_id"] is not None:
                entry["batches"].append(
                    BatchAllocation(
                        batch_id=r["batch_id"],
                        batch_number=r["batch_number"] or "",
                        quantity_from_batch=qty_disp,
                        expiry_date=(
                            r["expiry_date"].isoformat()
                            if hasattr(r["expiry_date"], "isoformat")
                            else str(r["expiry_date"] or "")
                        ),
                    )
                )

        items_list = [
            DispenseItemOut(
                **{
                    **val,
                    "is_partial": val["quantity_dispensed"] < (val["quantity_prescribed"] or Decimal("0")),
                }
            )
            for val in grouped.values()
        ]
        history.append(
            PrescriptionDispenseHistoryItem(
                dispense_id=drow["id"],
                version=drow["version"],
                status=drow["status"],
                is_current=drow["is_current"],
                created_at=drow["created_at"],
                items=items_list,
            )
        )

    return PrescriptionDispenseHistoryOut(
        prescription_id=prescription_id,
        dispensed_by_item=dispensed_totals,
        course_by_item=course_by_item,
        dispenses=history,
    )


async def approve_substitution(
    db: AsyncSession,
    payload: SubstitutionApprovalRequest,
    *,
    item_row_id: UUID,
    approving_user_id: UUID,
    facility_id: UUID,
) -> DispenseItemOut:
    
    item_row = (
        await db.execute(
            text("""
                SELECT pdi.id, pdi.dispense_id, pdi.prescription_item_id,
                       pdi.quantity_prescribed, pdi.substitute_item_id, pdi.substitute_reason,
                       pdi.approval_status, pd.prescription_id
                FROM pharmacy_dispense_items pdi
                JOIN pharmacy_dispenses pd ON pd.id = pdi.dispense_id
                JOIN prescriptions p ON p.id = pd.prescription_id
                JOIN encounters e ON e.id = p.encounter_id
                WHERE pdi.id = :id
                  AND p.facility_id = :facility_id
                  AND e.provider_user_id = :approving_user_id
                FOR UPDATE OF pdi
            """),
            {
                "id": str(item_row_id),
                "facility_id": str(facility_id),
                "approving_user_id": str(approving_user_id),
            },
        )
    ).mappings().first()
    if item_row is None:
        raise HTTPException(status_code=404, detail="Dispense item not found")
    if item_row["approval_status"] != "pending":
        raise HTTPException(
            status_code=409,
            detail={"code": "not_pending", "current_status": item_row["approval_status"]},
        )

    if not payload.approved:
        await db.execute(
            text("""
                UPDATE pharmacy_dispense_items
                SET approval_status = 'rejected', approved_by = :approved_by,
                    approved_at = now(), rejection_reason = :reason
                WHERE id = :id
            """),
            {"approved_by": str(approving_user_id), "reason": payload.rejection_reason,
             "id": str(item_row_id)},
        )
        await _recompute_dispense_status(db, item_row["dispense_id"])
        await write_audit_log(
            db, facility_id=facility_id, user_id=approving_user_id, action="reject",
            resource_type="pharmacy_dispense_items", resource_id=item_row_id,
            new_value={"rejection_reason": payload.rejection_reason},
        )
        await _notify_substitution_stakeholders(
            db, prescription_id=item_row["prescription_id"],
            title="Substitution rejected",
            body=f"Reason: {payload.rejection_reason or 'not given'}",
            reference_id=str(item_row_id),
        )
        return DispenseItemOut(
            item_row_ids=[item_row_id], prescription_item_id=item_row["prescription_item_id"],
            quantity_prescribed=item_row["quantity_prescribed"], quantity_dispensed=Decimal("0"),
            is_substitute=True, substitute_item_id=item_row["substitute_item_id"],
            substitute_reason=payload.rejection_reason, is_partial=True,
            approval_status="rejected", rejection_reason=payload.rejection_reason, batches=[],
        )

    allocations, short = await _fefo_allocate(
        db, item_id=item_row["substitute_item_id"], facility_id=facility_id,
        quantity_needed=item_row["quantity_prescribed"],
    )
    if short > 0:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "insufficient_stock",
                "message": "Not enough stock across all batches to cover this substitution. "
                "Reject and ask the pharmacist to retry as a regular partial-allowed "
                "dispense instead.",
                "short_by": str(short),
            },
        )

    # Split across as many batches as _fefo_allocate needed (previously this
    # rejected anything requiring more than one batch, even though the
    # underlying allocator has always supported splitting). The first
    # allocation reuses the existing pending row; any further allocations
    # get their own new pharmacy_dispense_items rows sharing the same
    # dispense_id/prescription_item_id, matching the pattern already used
    # for normal (non-substitution) FEFO-split items.
    item_row_ids: list[UUID] = []
    batches_out: list[BatchAllocation] = []
    total_dispensed = Decimal("0")

    for i, alloc in enumerate(allocations):
        if i == 0:
            row_id = item_row_id
            await db.execute(
                text("""
                    UPDATE pharmacy_dispense_items
                    SET batch_id = :batch_id, quantity_dispensed = :qty,
                        approval_status = 'approved', approved_by = :approved_by, approved_at = now()
                    WHERE id = :id
                """),
                {"batch_id": str(alloc.batch_id), "qty": alloc.quantity,
                 "approved_by": str(approving_user_id), "id": str(row_id)},
            )
        else:
            row_id = uuid4()
            await db.execute(
                text("""
                    INSERT INTO pharmacy_dispense_items
                        (id, dispense_id, prescription_item_id, batch_id,
                         quantity_dispensed, is_substitute, substitute_item_id,
                         substitute_reason, approval_status, approved_by, approved_at)
                    VALUES
                        (:id, :dispense_id, :prescription_item_id, :batch_id,
                         :quantity_dispensed, true, :substitute_item_id,
                         :substitute_reason, 'approved', :approved_by, now())
                """),
                {
                    "id": str(row_id), "dispense_id": item_row["dispense_id"],
                    "prescription_item_id": str(item_row["prescription_item_id"]),
                    "batch_id": str(alloc.batch_id), "quantity_dispensed": alloc.quantity,
                    "substitute_item_id": str(item_row["substitute_item_id"]),
                    "substitute_reason": item_row["substitute_reason"],
                    "approved_by": str(approving_user_id),
                },
            )

        await db.execute(
            text("""
                INSERT INTO stock_ledger
                    (id, item_id, batch_id, transaction_type, quantity,
                     reference_type, reference_id, performed_by)
                SELECT :ledger_id, ib.item_id, ib.id, 'issue', :neg_qty,
                       'pharmacy_dispense', :dispense_id, :performed_by
                FROM inventory_batches ib WHERE ib.id = :batch_id
            """),
            {
                "ledger_id": str(uuid4()), "neg_qty": -alloc.quantity,
                "dispense_id": item_row["dispense_id"], "performed_by": str(approving_user_id),
                "batch_id": str(alloc.batch_id),
            },
        )

        item_row_ids.append(row_id)
        total_dispensed += alloc.quantity
        batches_out.append(BatchAllocation(
            batch_id=alloc.batch_id, batch_number=alloc.batch_number,
            quantity_from_batch=alloc.quantity,
            expiry_date=alloc.expiry_date.isoformat() if hasattr(alloc.expiry_date, "isoformat")
            else str(alloc.expiry_date),
        ))

    await _recompute_dispense_status(db, item_row["dispense_id"])
    await write_audit_log(
        db, facility_id=facility_id, user_id=approving_user_id, action="approve",
        resource_type="pharmacy_dispense_items", resource_id=item_row_id,
        new_value={
            "batches": [
                {"batch_id": str(b.batch_id), "quantity": str(b.quantity_from_batch)}
                for b in batches_out
            ],
            "total_dispensed": str(total_dispensed),
        },
    )
    await _notify_substitution_stakeholders(
        db, prescription_id=item_row["prescription_id"], title="Substitution approved",
        body=f"Dispensed {total_dispensed} across {len(batches_out)} batch"
             f"{'es' if len(batches_out) != 1 else ''}",
        reference_id=str(item_row_id),
    )

    return DispenseItemOut(
        item_row_ids=item_row_ids, prescription_item_id=item_row["prescription_item_id"],
        quantity_prescribed=item_row["quantity_prescribed"], quantity_dispensed=total_dispensed,
        is_substitute=True, substitute_item_id=item_row["substitute_item_id"],
        substitute_reason=None, is_partial=total_dispensed < item_row["quantity_prescribed"],
        approval_status="approved",
        batches=batches_out,
    )


async def get_pending_substitutions(
    db: AsyncSession,
    *,
    facility_id: UUID,
    doctor_user_id: UUID,
) -> PendingSubstitutionResponse:
    rows = (
        await db.execute(
            text("""
                SELECT
                    pdi.id AS item_id,
                    pd.id AS dispense_id,
                    pd.prescription_id,
                    pdi.prescription_item_id,
                    p.patient_id,
                    pt.full_name AS patient_full_name,
                    pt.uhid,
                    pi.medicine_name AS prescribed_medicine_name,
                    pdi.substitute_item_id,
                    si.name AS substitute_medicine_name,
                    si.strength AS substitute_strength,
                    si.form AS substitute_form,
                    pdi.quantity_prescribed AS quantity_requested,
                    pdi.substitute_reason,
                    pdi.created_at AS requested_at
                FROM pharmacy_dispense_items pdi
                JOIN pharmacy_dispenses pd ON pd.id = pdi.dispense_id
                JOIN prescriptions p ON p.id = pd.prescription_id
                JOIN encounters e ON e.id = p.encounter_id
                JOIN patients pt ON pt.id = p.patient_id
                JOIN prescription_items pi ON pi.id = pdi.prescription_item_id
                JOIN inventory_items si ON si.id = pdi.substitute_item_id
                WHERE pdi.approval_status = 'pending'
                  AND pd.is_current
                  AND p.facility_id = :facility_id
                  AND e.provider_user_id = :doctor_user_id
                ORDER BY pdi.created_at ASC
            """),
            {
                "facility_id": str(facility_id),
                "doctor_user_id": str(doctor_user_id),
            },
        )
    ).mappings().all()
    items = [PendingSubstitutionOut(**dict(row)) for row in rows]
    return PendingSubstitutionResponse(items=items, total=len(items))


async def get_decided_substitutions(
    db: AsyncSession,
    *,
    facility_id: UUID,
    doctor_user_id: UUID,
    limit: int,
    offset: int,
) -> DecidedSubstitutionResponse:
    """The doctor's own past answers, newest first.

    An approval filled from several batches is several rows with one answer
    (same dispense, item, medicine and moment), so the rows are added up.
    """
    rows = (
        await db.execute(
            text("""
                SELECT
                    (array_agg(pdi.id ORDER BY pdi.created_at, pdi.id))[1] AS item_id,
                    pt.full_name AS patient_full_name,
                    pt.uhid,
                    pi.medicine_name AS prescribed_medicine_name,
                    si.name AS substitute_medicine_name,
                    si.strength AS substitute_strength,
                    si.form AS substitute_form,
                    pdi.approval_status AS decision,
                    COALESCE(SUM(pdi.quantity_dispensed), 0) AS quantity_dispensed,
                    MAX(pdi.substitute_reason) AS substitute_reason,
                    MAX(pdi.rejection_reason) AS rejection_reason,
                    pdi.approved_at AS decided_at,
                    COUNT(*) OVER () AS total
                FROM pharmacy_dispense_items pdi
                JOIN pharmacy_dispenses pd ON pd.id = pdi.dispense_id
                JOIN prescriptions p ON p.id = pd.prescription_id
                JOIN patients pt ON pt.id = p.patient_id
                JOIN prescription_items pi ON pi.id = pdi.prescription_item_id
                JOIN inventory_items si ON si.id = pdi.substitute_item_id
                WHERE pdi.approved_by = :doctor_user_id
                  AND pdi.approval_status IN ('approved', 'rejected')
                  AND pdi.approved_at IS NOT NULL
                  AND p.facility_id = :facility_id
                GROUP BY pdi.dispense_id, pdi.prescription_item_id, pdi.approval_status,
                         pdi.approved_at, pt.id, pi.id, si.id
                ORDER BY pdi.approved_at DESC, item_id
                LIMIT :limit OFFSET :offset
            """),
            {
                "facility_id": str(facility_id),
                "doctor_user_id": str(doctor_user_id),
                "limit": limit,
                "offset": offset,
            },
        )
    ).mappings().all()
    return DecidedSubstitutionResponse(
        items=[DecidedSubstitutionOut(**dict(row)) for row in rows],
        total=rows[0]["total"] if rows else 0,
    )


async def _recompute_dispense_status(db: AsyncSession, dispense_id: str) -> None:
    """After a substitution is approved/rejected, re-derive the parent
    pharmacy_dispenses.status from all active items on the prescription across
    all non-cancelled dispense versions.

    Aggregated per prescription_item_id, not per row: a FEFO split across
    several batches produces multiple pharmacy_dispense_items rows for the
    same prescription item, each carrying the item's full quantity_prescribed.
    """
    parent_row = (
        await db.execute(
            text("SELECT prescription_id FROM pharmacy_dispenses WHERE id = :id"),
            {"id": str(dispense_id)},
        )
    ).mappings().first()
    if parent_row is None:
        return
    prescription_id = parent_row["prescription_id"]

    active_items = (
        await db.execute(
            text("""
                SELECT id
                FROM prescription_items
                WHERE prescription_id = :pid
                  AND status NOT IN ('cancelled', 'stopped')
                  AND medicine_item_id IS NOT NULL
            """),
            {"pid": str(prescription_id)},
        )
    ).mappings().all()
    # A stopped medicine is owed nothing more, however little of it was handed out.
    stopped_ids = {
        str(row["id"])
        for row in (
            await db.execute(
                text("SELECT id FROM prescription_items WHERE prescription_id = :pid AND status = 'stopped'"),
                {"pid": str(prescription_id)},
            )
        ).mappings()
    }

    rows = (
        await db.execute(
            text("""
                SELECT pdi.approval_status, pdi.prescription_item_id,
                       pdi.quantity_prescribed, pdi.quantity_dispensed
                FROM pharmacy_dispense_items pdi
                JOIN pharmacy_dispenses pd ON pd.id = pdi.dispense_id
                WHERE pd.prescription_id = :pid
                  AND pd.status <> 'cancelled'
            """),
            {"pid": str(prescription_id)},
        )
    ).mappings().all()

    by_item: dict[str, dict[str, Decimal]] = {
        str(r["id"]): {"prescribed": Decimal("0"), "dispensed": Decimal("0")}
        for r in active_items
    }
    for r in rows:
        key = str(r["prescription_item_id"])
        if key in stopped_ids:
            continue
        agg = by_item.setdefault(key, {"prescribed": Decimal("0"), "dispensed": Decimal("0")})
        if r["approval_status"] != "rejected":
            agg["prescribed"] = max(agg["prescribed"], r["quantity_prescribed"] or Decimal("0"))
            agg["dispensed"] += r["quantity_dispensed"] or Decimal("0")

    if any(r["approval_status"] == "pending" for r in rows):
        new_status = DispenseStatus.DOCTOR_APPROVAL_REQUIRED
    elif not by_item and stopped_ids:
        # Everything left on it was stopped: done if some was handed out, else called off.
        handed_out = any((r["quantity_dispensed"] or Decimal("0")) > Decimal("0") for r in rows)
        new_status = DispenseStatus.DISPENSED if handed_out else DispenseStatus.CANCELLED
    elif by_item and all(
        agg["dispensed"] > Decimal("0") and agg["dispensed"] >= agg["prescribed"]
        for agg in by_item.values()
    ):
        new_status = DispenseStatus.DISPENSED
    elif any(agg["dispensed"] > Decimal("0") for agg in by_item.values()):
        new_status = DispenseStatus.PARTIALLY_DISPENSED
    else:
        new_status = DispenseStatus.OUT_OF_STOCK

    await db.execute(
        text("UPDATE pharmacy_dispenses SET status = :status, updated_at = now() WHERE id = :id"),
        {"status": new_status, "id": str(dispense_id)},
    )

# ---------------------------------------------------------------------------
# Pharmacy MIS report
# ---------------------------------------------------------------------------

async def _facility_business_date(db: AsyncSession, facility_id: UUID) -> _date:
    """Current business date for this facility - schema doc's blanket rule:
    business dates use the facility's IANA timezone, never bare UTC now() or
    CURRENT_DATE. Used only to default date_to/date_from when the caller
    omits them.
    """
    row = (
        await db.execute(
            text("SELECT (now() AT TIME ZONE timezone)::date AS business_date "
                 "FROM facilities WHERE id = :id"),
            {"id": str(facility_id)},
        )
    ).mappings().first()
    if row is None:
        raise HTTPException(status_code=404, detail="Facility not found")
    return row["business_date"]


async def _facility_timezone(db: AsyncSession, facility_id: UUID) -> str:
    """Facility's IANA timezone string - sibling to _facility_business_date,
    for callers that need the raw timezone to bind as a query param rather
    than a computed business date.
    """
    row = (
        await db.execute(
            text("SELECT timezone FROM facilities WHERE id = :id"),
            {"id": str(facility_id)},
        )
    ).mappings().first()
    if row is None:
        raise HTTPException(status_code=404, detail="Facility not found")
    return row["timezone"]


async def get_pharmacy_mis_report(
    db: AsyncSession,
    *,
    facility_id: UUID,
    date_from: _date | None,
    date_to: _date | None,
    expiry_window_days: int = 30,
) -> _PharmacyMisReport:
    """
    Read-only aggregate - no mutation, so per app/audit/service.py's own
    manual-path/query-path split this does NOT call write_audit_log().

    fill_rate/turnaround anchor on prescriptions.created_at; stockout/
    substitution counts anchor on pharmacy_dispenses.created_at instead.

    expiring_batches_count/expiring_stock_value are NOT period-scoped -
    always a snapshot as of now, relative to period_end + expiry_window_days.
    """
    resolved_date_to = date_to or await _facility_business_date(db, facility_id)
    resolved_date_from = date_from or (resolved_date_to - _timedelta(days=30))
    if resolved_date_from > resolved_date_to:
        raise HTTPException(422, "date_from must be on or before date_to")

    facility_id_str = str(facility_id)
    tz = await _facility_timezone(db, facility_id)
    params = {
        "facility_id": facility_id_str,
        "date_from": resolved_date_from,
        "date_to": resolved_date_to,
        "tz": tz,
    }

    prescriptions_total = (
        await db.execute(
            text("""
                SELECT count(*)
                FROM prescriptions p
                JOIN patients pt ON pt.id = p.patient_id
                WHERE pt.facility_id = :facility_id
                  AND (p.created_at AT TIME ZONE :tz)::date BETWEEN :date_from AND :date_to
            """),
            params,
        )
    ).scalar_one()

    dispense_stats = (
        await db.execute(
            text("""
                SELECT
                    count(*) AS dispenses_total,
                    count(*) FILTER (WHERE pd.status = :out_of_stock) AS stockout_count,
                    count(*) FILTER (WHERE pd.status = :dispensed) AS dispensed_count
                FROM pharmacy_dispenses pd
                JOIN prescriptions p ON p.id = pd.prescription_id
                JOIN patients pt ON pt.id = p.patient_id
                WHERE pt.facility_id = :facility_id
                  AND (pd.created_at AT TIME ZONE :tz)::date BETWEEN :date_from AND :date_to
            """),
            {**params, "out_of_stock": DispenseStatus.OUT_OF_STOCK, "dispensed": DispenseStatus.DISPENSED},
        )
    ).mappings().one()
    dispenses_total = dispense_stats["dispenses_total"]
    stockout_count = dispense_stats["stockout_count"]
    dispensed_count = dispense_stats["dispensed_count"]

    substitution_count = (
        await db.execute(
            text("""
                SELECT count(*)
                FROM pharmacy_dispense_items pdi
                JOIN pharmacy_dispenses pd ON pd.id = pdi.dispense_id
                JOIN prescriptions p ON p.id = pd.prescription_id
                JOIN patients pt ON pt.id = p.patient_id
                WHERE pt.facility_id = :facility_id
                  AND (pd.created_at AT TIME ZONE :tz)::date BETWEEN :date_from AND :date_to
                  AND pdi.is_substitute
            """),
            params,
        )
    ).scalar_one()

    avg_turnaround_minutes = (
        await db.execute(
            text("""
                SELECT avg(EXTRACT(EPOCH FROM (pd.created_at - p.created_at)) / 60.0)
                FROM pharmacy_dispenses pd
                JOIN prescriptions p ON p.id = pd.prescription_id
                JOIN patients pt ON pt.id = p.patient_id
                WHERE pt.facility_id = :facility_id
                  AND (pd.created_at AT TIME ZONE :tz)::date BETWEEN :date_from AND :date_to
                  AND pd.version = 1
            """),
            params,
        )
    ).scalar_one()

    expiring = (
        await db.execute(
            text("""
                SELECT
                    count(*) AS expiring_batches_count,
                    COALESCE(sum(ib.quantity * COALESCE(ib.issue_rate_mrp, 0)), 0) AS expiring_stock_value
                FROM inventory_batches ib
                JOIN stock_locations sl ON sl.id = ib.stock_location_id
                WHERE sl.facility_id = :facility_id
                  AND ib.quantity > 0
                  AND ib.expiry_date <= (CAST(:date_to AS date) + (interval '1 day' * :window))
            """),
            {"facility_id": facility_id_str, "date_to": resolved_date_to, "window": expiry_window_days},
        )
    ).mappings().one()

    fill_rate_pct = (
        (Decimal(dispensed_count) / Decimal(prescriptions_total) * 100)
        if prescriptions_total > 0 else Decimal("0")
    )
    substitution_rate_pct = (
        (Decimal(substitution_count) / Decimal(dispenses_total) * 100)
        if dispenses_total > 0 else Decimal("0")
    )

    return _PharmacyMisReport(
        facility_id=facility_id,
        period_start=resolved_date_from,
        period_end=resolved_date_to,
        prescriptions_total=prescriptions_total,
        dispenses_total=dispenses_total,
        fill_rate_pct=fill_rate_pct,
        stockout_count=stockout_count,
        substitution_count=substitution_count,
        substitution_rate_pct=substitution_rate_pct,
        avg_turnaround_minutes=(
            Decimal(str(avg_turnaround_minutes)) if avg_turnaround_minutes is not None else None
        ),
        expiring_batches_count=expiring["expiring_batches_count"],
        expiring_stock_value=Decimal(str(expiring["expiring_stock_value"])),
    )


# -- B6-W5-01: GRN --------------------------------------------------------

async def _validate_grn_purchase_order(
    db: AsyncSession,
    payload: GrnCreate,
    *,
    facility_id: UUID,
    lock: bool = False,
) -> None:
    """Validate both optional receiving and PO-linked receiving.

    A PO is deliberately optional for donations and emergency purchases.  If
    supplied, however, the PO is the receiving contract: tenant, supplier,
    lifecycle, item set and remaining quantities must all agree.
    """
    supplier = (
        await db.execute(
            text("""
                SELECT id FROM suppliers
                WHERE id = :id AND facility_id = :facility_id AND is_active = true
            """),
            {"id": str(payload.supplier_id), "facility_id": str(facility_id)},
        )
    ).first()
    if supplier is None:
        raise HTTPException(status_code=404, detail="Active supplier not found")
    item_names: dict[UUID, str] = {}
    for item in payload.items:
        inventory_item = (
            await db.execute(
                text("""
                    SELECT ii.id, ii.name FROM inventory_items ii
                    LEFT JOIN departments d ON d.id = ii.owning_department_id
                    WHERE ii.id = :id AND ii.is_active = true
                      AND (ii.owning_department_id IS NULL OR d.facility_id = :facility_id)
                """),
                {"id": str(item.item_id), "facility_id": str(facility_id)},
            )
        ).mappings().first()
        if inventory_item is None:
            raise HTTPException(status_code=404, detail="Selected inventory item is not active in this facility")
        item_names[item.item_id] = inventory_item["name"]
    if payload.purchase_order_id is None:
        return

    lock_clause = " FOR UPDATE" if lock else ""
    po = (
        await db.execute(
            text("""
                SELECT id, supplier_id, status FROM purchase_orders
                WHERE id = :id AND facility_id = :facility_id
            """ + lock_clause),
            {"id": str(payload.purchase_order_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if po is None:
        raise HTTPException(status_code=404, detail="Purchase order not found")
    if po["supplier_id"] != payload.supplier_id:
        raise HTTPException(status_code=409, detail="GRN supplier does not match purchase order")
    if po["status"] not in {"approved", "sent", "partially_received"}:
        raise HTTPException(
            status_code=409,
            detail=f"Purchase order in status '{po['status']}' cannot receive stock",
        )
    lines = (
        await db.execute(
            text("""
                SELECT poi.item_id, poi.quantity,
                       COALESCE(SUM(CASE WHEN g.status = 'verified'
                           THEN gi.quantity ELSE 0 END), 0) AS received_quantity
                FROM purchase_order_items poi
                LEFT JOIN grn g ON g.purchase_order_id = poi.purchase_order_id
                LEFT JOIN grn_items gi ON gi.grn_id = g.id AND gi.item_id = poi.item_id
                WHERE poi.purchase_order_id = :id
                GROUP BY poi.id
            """),
            {"id": str(payload.purchase_order_id)},
        )
    ).mappings().all()
    by_item = {line["item_id"]: line for line in lines}
    requested_by_item: dict[UUID, Decimal] = {}
    for item in payload.items:
        requested_by_item[item.item_id] = (
            requested_by_item.get(item.item_id, Decimal("0")) + item.quantity
        )
    for item_id, requested_quantity in requested_by_item.items():
        label = item_names.get(item_id, "selected item")
        line = by_item.get(item_id)
        if line is None:
            raise HTTPException(
                status_code=409, detail=f"{label} is not listed on the selected purchase order"
            )
        remaining = line["quantity"] - line["received_quantity"]
        if requested_quantity > remaining:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"{requested_quantity.normalize():f} of {label} is more than the {remaining.normalize():f} still due on this purchase order"
                ),
            )


async def _refuse_future_receipt(db: AsyncSession, received_date: _date, *, facility_id: UUID) -> None:
    if received_date > await facility_today(db, facility_id):
        raise HTTPException(
            status_code=422,
            detail={"code": "received_in_future", "message": "The received date cannot be in the future."},
        )


async def create_grn(
    db: AsyncSession,
    payload: GrnCreate,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> GrnOut:
    await _refuse_future_receipt(db, payload.received_date, facility_id=facility_id)
    await _validate_grn_purchase_order(db, payload, facility_id=facility_id)
    grn_id = uuid4()
    await db.execute(
        text("""
            INSERT INTO grn
                (id, facility_id, supplier_id, purchase_order_id, invoice_number,
                 received_date, status, created_by, updated_by)
            VALUES
                (:id, :facility_id, :supplier_id, :purchase_order_id, :invoice_number,
                 :received_date, 'draft', :user_id, :user_id)
        """),
        {
            "id": str(grn_id), "facility_id": str(facility_id),
            "supplier_id": str(payload.supplier_id),
            "purchase_order_id": (
                str(payload.purchase_order_id) if payload.purchase_order_id else None
            ),
            "invoice_number": payload.invoice_number,
            "received_date": payload.received_date,
            "user_id": str(current_user_id),
        },
    )

    items_out: list[GrnItemOut] = []
    for item in payload.items:
        item_id = uuid4()
        await db.execute(
            text("""
                INSERT INTO grn_items
                    (id, grn_id, item_id, batch_number, expiry_date, quantity, unit_price, issue_rate_mrp)
                VALUES
                    (:id, :grn_id, :item_id, :batch_number, :expiry_date, :quantity, :unit_price, :issue_rate_mrp)
            """),
            {
                "id": str(item_id), "grn_id": str(grn_id), "item_id": str(item.item_id),
                "batch_number": item.batch_number, "expiry_date": item.expiry_date,
                "quantity": item.quantity, "unit_price": item.unit_price,
                "issue_rate_mrp": item.issue_rate_mrp,
            },
        )
        items_out.append(GrnItemOut(
            id=item_id, item_id=item.item_id, batch_number=item.batch_number,
            expiry_date=item.expiry_date, quantity=item.quantity,
            unit_price=item.unit_price, issue_rate_mrp=item.issue_rate_mrp,
        ))

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="create",
        resource_type="grn", resource_id=grn_id,
        new_value={
            "supplier_id": str(payload.supplier_id),
            "purchase_order_id": (
                str(payload.purchase_order_id) if payload.purchase_order_id else None
            ),
            "item_count": len(items_out),
        },
    )

    return GrnOut(
        id=grn_id, supplier_id=payload.supplier_id,
        purchase_order_id=payload.purchase_order_id, invoice_number=payload.invoice_number,
        received_date=payload.received_date, status="draft", items=items_out,
    )


async def get_grn(
    db: AsyncSession,
    grn_id: UUID,
    *,
    facility_id: UUID,
) -> GrnOut:
    grn_row = (
        await db.execute(
            text("""
                SELECT id, supplier_id, purchase_order_id, invoice_number, received_date, status
                FROM grn WHERE id = :id AND facility_id = :facility_id
            """),
            {"id": str(grn_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if grn_row is None:
        raise HTTPException(status_code=404, detail="GRN not found")
    grn_items = (
        await db.execute(
            text("""
                SELECT id, item_id, batch_number, expiry_date, quantity, unit_price, issue_rate_mrp
                FROM grn_items WHERE grn_id = :grn_id
            """),
            {"grn_id": str(grn_id)},
        )
    ).mappings().all()
    return GrnOut(
        id=grn_row["id"],
        supplier_id=grn_row["supplier_id"],
        purchase_order_id=grn_row["purchase_order_id"],
        invoice_number=grn_row["invoice_number"],
        received_date=grn_row["received_date"],
        status=grn_row["status"],
        items=[
            GrnItemOut(
                id=gi["id"], item_id=gi["item_id"], batch_number=gi["batch_number"],
                expiry_date=gi["expiry_date"], quantity=gi["quantity"],
                unit_price=gi["unit_price"], issue_rate_mrp=gi["issue_rate_mrp"],
            )
            for gi in grn_items
        ],
    )


async def update_grn(
    db: AsyncSession,
    grn_id: UUID,
    payload: GrnUpdate,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> GrnOut:
    grn_row = (
        await db.execute(
            text("""
                SELECT id, supplier_id, purchase_order_id, invoice_number, received_date, status
                FROM grn WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(grn_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if grn_row is None:
        raise HTTPException(status_code=404, detail="GRN not found")
    if grn_row["status"] != "draft":
        raise HTTPException(status_code=409, detail="Only draft goods receipts can be edited")

    next_supplier = payload.supplier_id or grn_row["supplier_id"]
    next_invoice = payload.invoice_number if payload.invoice_number is not None else grn_row["invoice_number"]
    next_received_date = payload.received_date or grn_row["received_date"]
    await _refuse_future_receipt(db, next_received_date, facility_id=facility_id)

    if payload.items is not None:
        validation_payload = GrnCreate(
            supplier_id=next_supplier,
            purchase_order_id=grn_row["purchase_order_id"],
            invoice_number=next_invoice,
            received_date=next_received_date,
            items=payload.items,
        )
        await _validate_grn_purchase_order(db, validation_payload, facility_id=facility_id)

    await db.execute(
        text("""
            UPDATE grn
            SET supplier_id = :supplier_id, invoice_number = :invoice_number,
                received_date = :received_date, updated_by = :user_id, updated_at = now()
            WHERE id = :id
        """),
        {
            "supplier_id": str(next_supplier),
            "invoice_number": next_invoice,
            "received_date": next_received_date,
            "user_id": str(current_user_id),
            "id": str(grn_id),
        },
    )

    if payload.items is not None:
        await db.execute(text("DELETE FROM grn_items WHERE grn_id = :id"), {"id": str(grn_id)})
        for item in payload.items:
            await db.execute(
                text("""
                    INSERT INTO grn_items
                        (id, grn_id, item_id, batch_number, expiry_date, quantity, unit_price, issue_rate_mrp)
                    VALUES
                        (:id, :grn_id, :item_id, :batch_number, :expiry_date, :quantity, :unit_price, :issue_rate_mrp)
                """),
                {
                    "id": str(uuid4()), "grn_id": str(grn_id), "item_id": str(item.item_id),
                    "batch_number": item.batch_number, "expiry_date": item.expiry_date,
                    "quantity": item.quantity, "unit_price": item.unit_price,
                    "issue_rate_mrp": item.issue_rate_mrp,
                },
            )

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="update",
        resource_type="grn", resource_id=grn_id,
        new_value={"invoice_number": next_invoice, "received_date": str(next_received_date)},
    )
    return await get_grn(db, grn_id, facility_id=facility_id)


async def cancel_grn(
    db: AsyncSession,
    grn_id: UUID,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> GrnOut:
    grn_row = (
        await db.execute(
            text("""
                SELECT id, supplier_id, purchase_order_id, invoice_number, received_date, status
                FROM grn WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(grn_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if grn_row is None:
        raise HTTPException(status_code=404, detail="GRN not found")
    if grn_row["status"] != "draft":
        raise HTTPException(status_code=409, detail="Only draft goods receipts can be cancelled")

    await db.execute(
        text("UPDATE grn SET status = 'cancelled', updated_by = :user_id, updated_at = now() WHERE id = :id"),
        {"user_id": str(current_user_id), "id": str(grn_id)},
    )
    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="cancel",
        resource_type="grn", resource_id=grn_id,
        old_value={"status": grn_row["status"]}, new_value={"status": "cancelled"},
    )
    return await get_grn(db, grn_id, facility_id=facility_id)


async def verify_grn(
    db: AsyncSession,
    grn_id: UUID,
    payload: GrnVerifyRequest,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> GrnOut:
    grn_row = (
        await db.execute(
            text("""
                SELECT id, supplier_id, purchase_order_id, invoice_number,
                       received_date, status, created_by
                FROM grn WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(grn_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if grn_row is None:
        raise HTTPException(status_code=404, detail="GRN not found")
    if grn_row["status"] not in ("draft", "received"):
        raise HTTPException(status_code=409, detail=f"Cannot verify GRN in status '{grn_row['status']}'")
    if grn_row["created_by"] is not None and str(grn_row["created_by"]) == str(current_user_id):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "self_verification_forbidden",
                "message": "You recorded this goods receipt, so a different user must verify it into stock.",
            },
        )

    loc_row = (
        await db.execute(
            text("SELECT id FROM stock_locations WHERE id = :id AND facility_id = :facility_id"),
            {"id": str(payload.stock_location_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if loc_row is None:
        raise HTTPException(status_code=404, detail="Stock location not found for this facility")

    grn_items = (
        await db.execute(
            text("""
                SELECT id, item_id, batch_number, expiry_date, quantity, unit_price, issue_rate_mrp
                FROM grn_items WHERE grn_id = :grn_id
            """),
            {"grn_id": str(grn_id)},
        )
    ).mappings().all()
    if not grn_items:
        raise HTTPException(status_code=409, detail="GRN has no items")
    if any(not (item["batch_number"] or "").strip() or item["expiry_date"] is None for item in grn_items):
        raise HTTPException(
            status_code=409,
            detail="Every GRN line needs a batch number and expiry date before verification",
        )

    if grn_row["purchase_order_id"] is not None:
        validation_payload = GrnCreate(
            supplier_id=grn_row["supplier_id"],
            purchase_order_id=grn_row["purchase_order_id"],
            invoice_number=grn_row["invoice_number"],
            received_date=grn_row["received_date"],
            items=[
                {
                    "item_id": item["item_id"],
                    "batch_number": item["batch_number"],
                    "expiry_date": item["expiry_date"],
                    "quantity": item["quantity"],
                    "unit_price": item["unit_price"],
                    "issue_rate_mrp": item["issue_rate_mrp"],
                }
                for item in grn_items
            ],
        )
        await _validate_grn_purchase_order(
            db, validation_payload, facility_id=facility_id, lock=True
        )

    items_out: list[GrnItemOut] = []
    for gi in grn_items:
        existing_batch = (
            await db.execute(
                text("""
                    SELECT id, quantity, issue_rate_mrp FROM inventory_batches
                    WHERE item_id = :item_id AND batch_number = :batch_number
                      AND stock_location_id = :loc_id
                    FOR UPDATE
                """),
                {
                    "item_id": str(gi["item_id"]), "batch_number": gi["batch_number"],
                    "loc_id": str(payload.stock_location_id),
                },
            )
        ).mappings().first()

        effective_mrp = gi["issue_rate_mrp"] if gi["issue_rate_mrp"] is not None else gi["unit_price"]
        if existing_batch is not None:
            batch_id = existing_batch["id"]
            if effective_mrp is not None and existing_batch["issue_rate_mrp"] is None:
                await db.execute(
                    text("UPDATE inventory_batches SET issue_rate_mrp = :mrp, updated_at = now() WHERE id = :id"),
                    {"mrp": effective_mrp, "id": str(batch_id)},
                )
        else:
            batch_id = uuid4()
            await db.execute(
                text("""
                    INSERT INTO inventory_batches
                        (id, item_id, batch_number, expiry_date, quantity,
                         purchase_rate, issue_rate_mrp, stock_location_id)
                    VALUES
                        (:id, :item_id, :batch_number, :expiry_date, 0,
                         :purchase_rate, :issue_rate_mrp, :loc_id)
                """),
                {
                    "id": str(batch_id), "item_id": str(gi["item_id"]),
                    "batch_number": gi["batch_number"], "expiry_date": gi["expiry_date"],
                    "purchase_rate": gi["unit_price"],
                    "issue_rate_mrp": effective_mrp,
                    "loc_id": str(payload.stock_location_id),
                },
            )

        ledger_id = uuid4()
        await db.execute(
            text("""
                INSERT INTO stock_ledger
                    (id, item_id, batch_id, transaction_type, quantity,
                     reference_type, reference_id, performed_by)
                VALUES
                    (:id, :item_id, :batch_id, 'purchase', :qty,
                     'grn', :grn_id, :user_id)
            """),
            {
                "id": str(ledger_id), "item_id": str(gi["item_id"]), "batch_id": str(batch_id),
                "qty": gi["quantity"], "grn_id": str(grn_id), "user_id": str(current_user_id),
            },
        )

        items_out.append(GrnItemOut(
            id=gi["id"], item_id=gi["item_id"], batch_number=gi["batch_number"],
            expiry_date=gi["expiry_date"], quantity=gi["quantity"],
            unit_price=gi["unit_price"], issue_rate_mrp=gi["issue_rate_mrp"],
        ))

    await db.execute(
        text("UPDATE grn SET status = 'verified', updated_by = :user_id, "
             "updated_at = now() WHERE id = :id"),
        {"user_id": str(current_user_id), "id": str(grn_id)},
    )

    if grn_row["purchase_order_id"] is not None:
        receipt = (
            await db.execute(
                text("""
                    SELECT bool_and(received_quantity >= ordered_quantity) AS complete
                    FROM (
                        SELECT poi.quantity AS ordered_quantity,
                               COALESCE(SUM(CASE WHEN g.status = 'verified'
                                   THEN gi.quantity ELSE 0 END), 0) AS received_quantity
                        FROM purchase_order_items poi
                        LEFT JOIN grn g ON g.purchase_order_id = poi.purchase_order_id
                        LEFT JOIN grn_items gi
                          ON gi.grn_id = g.id AND gi.item_id = poi.item_id
                        WHERE poi.purchase_order_id = :id
                        GROUP BY poi.id
                    ) receipt_totals
                """),
                {"id": str(grn_row["purchase_order_id"])},
            )
        ).mappings().one()
        po_status = "received" if receipt["complete"] else "partially_received"
        await db.execute(
            text("""
                UPDATE purchase_orders SET status = :status, updated_by = :user_id,
                    updated_at = now() WHERE id = :id
            """),
            {
                "status": po_status,
                "user_id": str(current_user_id),
                "id": str(grn_row["purchase_order_id"]),
            },
        )
        await write_audit_log(
            db,
            facility_id=facility_id,
            user_id=current_user_id,
            action="update",
            resource_type="purchase_orders",
            resource_id=grn_row["purchase_order_id"],
            new_value={"status": po_status, "grn_id": str(grn_id)},
        )

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="verify",
        resource_type="grn", resource_id=grn_id,
        new_value={"stock_location_id": str(payload.stock_location_id), "item_count": len(items_out)},
    )

    return GrnOut(
        id=grn_id, supplier_id=grn_row["supplier_id"],
        purchase_order_id=grn_row["purchase_order_id"], invoice_number=grn_row["invoice_number"],
        received_date=grn_row["received_date"], status="verified", items=items_out,
    )


# -- B6-W5-01: Indents ----------------------------------------------------

async def create_indent(
    db: AsyncSession,
    payload: IndentCreate,
    *,
    current_user_id: UUID,
    facility_id: UUID,
    enforce_department_id: UUID | None = None,
) -> IndentOut:
    if enforce_department_id is not None and payload.department_id != enforce_department_id:
        raise HTTPException(
            status_code=403,
            detail="HODs can only raise stock indents for their own department",
        )
    dept_row = (
        await db.execute(
            text("SELECT id FROM departments WHERE id = :id AND facility_id = :facility_id"),
            {"id": str(payload.department_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if dept_row is None:
        raise HTTPException(status_code=404, detail="Department not found for this facility")

    indent_id = uuid4()
    await db.execute(
        text("""
            INSERT INTO indents
                (id, facility_id, department_id, status, created_by, updated_by)
            VALUES
                (:id, :facility_id, :department_id, 'requested', :user_id, :user_id)
        """),
        {
            "id": str(indent_id), "facility_id": str(facility_id),
            "department_id": str(payload.department_id), "user_id": str(current_user_id),
        },
    )

    items_out: list[IndentItemOut] = []
    for item in payload.items:
        item_id = uuid4()
        await db.execute(
            text("""
                INSERT INTO indent_items (id, indent_id, item_id, quantity_requested)
                VALUES (:id, :indent_id, :item_id, :quantity_requested)
            """),
            {
                "id": str(item_id), "indent_id": str(indent_id),
                "item_id": str(item.item_id), "quantity_requested": item.quantity_requested,
            },
        )
        items_out.append(IndentItemOut(
            id=item_id, item_id=item.item_id, quantity_requested=item.quantity_requested,
        ))

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="create",
        resource_type="indents", resource_id=indent_id,
        new_value={"department_id": str(payload.department_id), "item_count": len(items_out)},
    )

    return IndentOut(
        id=indent_id, department_id=payload.department_id, status="requested",
        approved_by=None, items=items_out,
    )


async def approve_indent(
    db: AsyncSession,
    indent_id: UUID,
    payload: IndentApprovalRequest,
    *,
    current_user_id: UUID,
    facility_id: UUID,
    decides_for_any_department: bool = False,
) -> IndentOut:
    """The department's HOD decides. An admin may too: a request the HOD raised
    can't be approved by the HOD, and a hospital has one per department."""
    indent_row = (
        await db.execute(
            text("""
                SELECT id, department_id, status, created_by FROM indents
                WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(indent_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if indent_row is None:
        raise HTTPException(status_code=404, detail="Indent not found")
    if indent_row["status"] != "requested":
        raise HTTPException(
            status_code=409, detail=f"Cannot decide indent in status '{indent_row['status']}'"
        )

    hod_row = (
        await db.execute(
            text("SELECT department_id FROM users WHERE id = :id"),
            {"id": str(current_user_id)},
        )
    ).mappings().first()
    if not decides_for_any_department and (
        hod_row is None or hod_row["department_id"] != indent_row["department_id"]
    ):
        raise HTTPException(
            status_code=403, detail="Only the HOD of this indent's own department may decide it"
        )

    # Maker-checker: the requester cannot decide their own indent. A HOD
    # raising an indent for their own department is the normal case, not an
    # edge case, so without this the dual sign-off #219 asks for collapses to
    # one person. Same rule create_adjustment/approve_adjustment already apply
    # below, and the same shape as emergency/service.py's merge approval.
    if indent_row["created_by"] == current_user_id:
        raise HTTPException(
            status_code=409,
            detail={"code": "self_approval_not_allowed",
                    "message": "The requester cannot approve their own indent"},
        )

    new_status = "approved" if payload.approve else "rejected"
    await db.execute(
        text("""
            UPDATE indents SET status = :status, approved_by = :user_id, decision_reason = :reason,
                updated_by = :user_id, updated_at = now()
            WHERE id = :id
        """),
        {
            "status": new_status, "user_id": str(current_user_id), "id": str(indent_id),
            "reason": payload.reason,
        },
    )

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id,
        action="approve" if payload.approve else "reject",
        resource_type="indents", resource_id=indent_id,
        new_value={"reason": payload.reason},
    )

    return IndentOut(
        id=indent_id, department_id=indent_row["department_id"], status=new_status,
        approved_by=current_user_id, decision_reason=payload.reason,
        items=await _indent_items(db, indent_id),
    )


async def _indent_items(db: AsyncSession, indent_id: UUID) -> list[IndentItemOut]:
    rows = (
        await db.execute(
            text("SELECT id, item_id, quantity_requested FROM indent_items WHERE indent_id = :id"),
            {"id": str(indent_id)},
        )
    ).mappings().all()
    return [
        IndentItemOut(id=row["id"], item_id=row["item_id"], quantity_requested=row["quantity_requested"])
        for row in rows
    ]


async def cancel_indent(
    db: AsyncSession, indent_id: UUID, *, current_user_id: UUID, facility_id: UUID
) -> IndentOut:
    """Whoever raised an indent takes it back while nobody has decided it."""
    row = (
        await db.execute(
            text("""
                SELECT department_id, status, created_by FROM indents
                WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(indent_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if row is None:
        raise HTTPException(status_code=404, detail="Indent not found")
    if row["created_by"] != current_user_id:
        raise HTTPException(
            status_code=403,
            detail={"code": "not_the_requester", "message": "Only the person who raised this indent can cancel it."},
        )
    if row["status"] != "requested":
        raise HTTPException(
            status_code=409,
            detail={"code": "indent_already_decided",
                    "message": "This indent has already been decided, so it can't be cancelled."},
        )
    await db.execute(
        text("UPDATE indents SET status = 'cancelled', updated_by = :user_id, updated_at = now() WHERE id = :id"),
        {"user_id": str(current_user_id), "id": str(indent_id)},
    )
    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="cancel",
        resource_type="indents", resource_id=indent_id,
        old_value={"status": "requested"}, new_value={"status": "cancelled"},
    )
    return IndentOut(
        id=indent_id, department_id=row["department_id"], status="cancelled",
        approved_by=None, items=await _indent_items(db, indent_id),
    )


async def issue_indent(
    db: AsyncSession,
    indent_id: UUID,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> IndentOut:
    indent_row = (
        await db.execute(
            text("""
                SELECT id, department_id, status, approved_by FROM indents
                WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(indent_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if indent_row is None:
        raise HTTPException(status_code=404, detail="Indent not found")
    if indent_row["status"] != "approved":
        raise HTTPException(
            status_code=409, detail=f"Cannot issue indent in status '{indent_row['status']}'"
        )
    # An admin may approve and may issue, but not both on one request.
    if indent_row["approved_by"] == current_user_id:
        raise HTTPException(
            status_code=409,
            detail={"code": "approver_cannot_issue",
                    "message": "You approved this request, so someone else has to issue it."},
        )

    items = (
        await db.execute(
            text("""
                SELECT ii_line.id, ii_line.item_id, ii_line.quantity_requested, inv.name AS item_name
                FROM indent_items ii_line
                JOIN inventory_items inv ON inv.id = ii_line.item_id
                WHERE ii_line.indent_id = :id
            """),
            {"id": str(indent_id)},
        )
    ).mappings().all()

    dest_loc = (
        await db.execute(
            text("""
                SELECT id FROM stock_locations
                WHERE facility_id = :facility_id AND department_id = :department_id
                ORDER BY created_at ASC
                LIMIT 1
            """),
            {"facility_id": str(facility_id), "department_id": str(indent_row["department_id"])},
        )
    ).mappings().first()
    dest_loc_id = dest_loc["id"] if dest_loc is not None else None

    items_out: list[IndentItemOut] = []
    for it in items:
        remaining = it["quantity_requested"]
        batches = (
            await db.execute(
                text("""
                    SELECT ib.id, ib.batch_number, ib.expiry_date, ib.purchase_rate,
                           ib.issue_rate_mrp, ib.stock_location_id,
                           (ib.quantity - ib.reserved_quantity) AS quantity
                    FROM inventory_batches ib
                    JOIN stock_locations sl ON sl.id = ib.stock_location_id
                    JOIN facilities fac ON fac.id = sl.facility_id
                    WHERE ib.item_id = :item_id AND sl.facility_id = :facility_id
                      -- A store supplies an indent. Without this the earliest batch
                      -- could come off another ward's shelf, or the requester's own.
                      AND COALESCE(sl.location_type, 'pharmacy') IN ('central', 'pharmacy')
                      AND sl.id IS DISTINCT FROM CAST(:dest_loc_id AS uuid)
                      AND ib.quantity > ib.reserved_quantity
                      AND ib.expiry_date >= (now() AT TIME ZONE fac.timezone)::date
                    ORDER BY ib.expiry_date ASC
                    FOR UPDATE OF ib
                """),
                {
                    "item_id": str(it["item_id"]), "facility_id": str(facility_id),
                    "dest_loc_id": str(dest_loc_id) if dest_loc_id else None,
                },
            )
        ).mappings().all()

        available = sum((b["quantity"] for b in batches), Decimal("0"))
        if available < remaining:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Insufficient unexpired stock for {it['item_name']}: "
                    f"requested {remaining}, available {available}"
                ),
            )

        for batch in batches:
            if remaining <= 0:
                break
            take = min(batch["quantity"], remaining)
            ledger_id = uuid4()
            await db.execute(
                text("""
                    INSERT INTO stock_ledger
                        (id, item_id, batch_id, transaction_type, quantity,
                         reference_type, reference_id, performed_by)
                    VALUES
                        (:id, :item_id, :batch_id, 'issue', :neg_qty,
                         'indent', :indent_id, :user_id)
                """),
                {
                    "id": str(ledger_id), "item_id": str(it["item_id"]),
                    "batch_id": str(batch["id"]), "neg_qty": -take,
                    "indent_id": str(indent_id), "user_id": str(current_user_id),
                },
            )
            # Credit destination department stock location when distinct from source store
            if dest_loc_id is not None and str(dest_loc_id) != str(batch["stock_location_id"]):
                existing_dest = (
                    await db.execute(
                        text("""
                            SELECT id FROM inventory_batches
                            WHERE item_id = :item_id AND batch_number = :batch_number
                              AND stock_location_id = :dest_loc_id
                            FOR UPDATE
                        """),
                        {
                            "item_id": str(it["item_id"]),
                            "batch_number": batch["batch_number"],
                            "dest_loc_id": str(dest_loc_id),
                        },
                    )
                ).mappings().first()
                if existing_dest is not None:
                    dest_batch_id = existing_dest["id"]
                else:
                    dest_batch_id = uuid4()
                    await db.execute(
                        text("""
                            INSERT INTO inventory_batches
                                (id, item_id, batch_number, expiry_date, quantity, reserved_quantity,
                                 purchase_rate, issue_rate_mrp, stock_location_id)
                            VALUES
                                (:id, :item_id, :batch_number, :expiry_date, 0, 0,
                                 :purchase_rate, :issue_rate_mrp, :dest_loc_id)
                        """),
                        {
                            "id": str(dest_batch_id), "item_id": str(it["item_id"]),
                            "batch_number": batch["batch_number"], "expiry_date": batch["expiry_date"],
                            "purchase_rate": batch["purchase_rate"],
                            "issue_rate_mrp": batch["issue_rate_mrp"],
                            "dest_loc_id": str(dest_loc_id),
                        },
                    )
                await db.execute(
                    text("""
                        INSERT INTO stock_ledger
                            (id, item_id, batch_id, transaction_type, quantity,
                             reference_type, reference_id, performed_by, reason)
                        VALUES
                            (:id, :item_id, :batch_id, 'transfer', :pos_qty,
                             'indent', :indent_id, :user_id, 'Indent received into department store')
                    """),
                    {
                        "id": str(uuid4()), "item_id": str(it["item_id"]),
                        "batch_id": str(dest_batch_id), "pos_qty": take,
                        "indent_id": str(indent_id), "user_id": str(current_user_id),
                    },
                )
            remaining -= take

        items_out.append(IndentItemOut(
            id=it["id"], item_id=it["item_id"], quantity_requested=it["quantity_requested"],
        ))

    await db.execute(
        text("""
            UPDATE indents SET status = 'issued', updated_by = :user_id, updated_at = now()
            WHERE id = :id
        """),
        {"user_id": str(current_user_id), "id": str(indent_id)},
    )

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="issue",
        resource_type="indents", resource_id=indent_id,
        new_value={"item_count": len(items_out)},
    )

    return IndentOut(
        id=indent_id, department_id=indent_row["department_id"], status="issued",
        approved_by=indent_row["approved_by"], items=items_out,
    )


# -- B6-W5-01: Reorder calc -----------------------------------------------

async def get_reorder_alerts(
    db: AsyncSession,
    *,
    facility_id: UUID,
) -> ReorderAlertsResponse:
    rows = (
        await db.execute(
            text("""
                SELECT
                    ii.id AS item_id,
                    ii.name AS item_name,
                    ii.reorder_level,
                    COALESCE(SUM(
                        CASE WHEN sl.id IS NOT NULL THEN ib.quantity ELSE 0 END
                    ), 0) AS current_stock
                FROM inventory_items ii
                LEFT JOIN inventory_batches ib ON ib.item_id = ii.id
                LEFT JOIN stock_locations sl
                    ON sl.id = ib.stock_location_id AND sl.facility_id = :facility_id
                WHERE ii.is_active
                GROUP BY ii.id, ii.name, ii.reorder_level
                HAVING COALESCE(SUM(
                    CASE WHEN sl.id IS NOT NULL THEN ib.quantity ELSE 0 END
                ), 0) <= ii.reorder_level
                ORDER BY ii.name
            """),
            {"facility_id": str(facility_id)},
        )
    ).mappings().all()

    return ReorderAlertsResponse(
        items=[
            ReorderAlertItem(
                item_id=r["item_id"], item_name=r["item_name"],
                reorder_level=r["reorder_level"], current_stock=r["current_stock"],
            )
            for r in rows
        ]
    )


# -- B6-W5-01: Adjustments (dual sign-off) --------------------------------

async def create_adjustment(
    db: AsyncSession,
    payload: AdjustmentCreate,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> AdjustmentOut:
    batch_row = (
        await db.execute(
            text("""
                SELECT ib.id FROM inventory_batches ib
                JOIN stock_locations sl ON sl.id = ib.stock_location_id
                WHERE ib.id = :batch_id AND ib.item_id = :item_id AND sl.facility_id = :facility_id
            """),
            {
                "batch_id": str(payload.batch_id), "item_id": str(payload.item_id),
                "facility_id": str(facility_id),
            },
        )
    ).mappings().first()
    if batch_row is None:
        raise HTTPException(status_code=404, detail="Batch not found for this item/facility")

    if payload.first_approver_id == current_user_id:
        raise HTTPException(
            status_code=422,
            detail="The designated first approver must be different from the creator",
        )

    # The picker is a convenience, not authorization. Direct callers must not
    # nominate inactive/foreign staff, or turn a missing ID into a database 500.
    nominee = await db.scalar(text("""
        SELECT keycloak_sub FROM users
        WHERE id = :id AND facility_id = :facility_id AND is_active = true
    """), {"id": str(payload.first_approver_id), "facility_id": str(facility_id)})
    if nominee is None:
        raise HTTPException(404, "First approver not found")
    if nominee not in await directory.stock_approver_subs():
        raise HTTPException(
            status_code=422,
            detail={
                "code": "not_a_stock_approver",
                "message": "Choose a pharmacist, admin, supervisor or head of department as the first approver.",
            },
        )

    adjustment_id = uuid4()
    await db.execute(
        text("""
            INSERT INTO adjustments
                (id, facility_id, item_id, batch_id, quantity_change, reason,
                 first_approver_id, status, created_by, updated_by)
            VALUES
                (:id, :facility_id, :item_id, :batch_id, :quantity_change, :reason,
                 :first_approver_id, 'pending', :user_id, :user_id)
        """),
        {
            "id": str(adjustment_id), "facility_id": str(facility_id),
            "item_id": str(payload.item_id), "batch_id": str(payload.batch_id),
            "quantity_change": payload.quantity_change, "reason": payload.reason,
            "first_approver_id": str(payload.first_approver_id),
            "user_id": str(current_user_id),
        },
    )

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id, action="create",
        resource_type="adjustments", resource_id=adjustment_id,
        new_value={
            "item_id": str(payload.item_id), "batch_id": str(payload.batch_id),
            "quantity_change": str(payload.quantity_change), "reason": payload.reason,
        },
    )

    return AdjustmentOut(
        id=adjustment_id, item_id=payload.item_id, batch_id=payload.batch_id,
        quantity_change=payload.quantity_change, reason=payload.reason,
        first_approver_id=payload.first_approver_id, second_approver_id=None, status="pending",
    )


async def approve_adjustment(
    db: AsyncSession,
    adjustment_id: UUID,
    payload: AdjustmentApprovalRequest,
    *,
    current_user_id: UUID,
    facility_id: UUID,
) -> AdjustmentOut:
    adj_row = (
        await db.execute(
            text("""
                SELECT id, item_id, batch_id, quantity_change, reason,
                       first_approver_id, status, created_by
                FROM adjustments WHERE id = :id AND facility_id = :facility_id FOR UPDATE
            """),
            {"id": str(adjustment_id), "facility_id": str(facility_id)},
        )
    ).mappings().first()
    if adj_row is None:
        raise HTTPException(status_code=404, detail="Adjustment not found")
    if adj_row["status"] != "pending":
        raise HTTPException(
            status_code=409, detail=f"Cannot decide adjustment in status '{adj_row['status']}'"
        )
    if current_user_id == adj_row["first_approver_id"] or current_user_id == adj_row["created_by"]:
        raise HTTPException(
            status_code=403,
            detail="The second approver must be different from both the creator and the first approver",
        )

    if payload.approve and adj_row["quantity_change"] < 0:
        available = (
            await db.execute(
                text("""
                    SELECT quantity - reserved_quantity AS available
                    FROM inventory_batches WHERE id = :id FOR UPDATE
                """),
                {"id": str(adj_row["batch_id"])},
            )
        ).scalar_one()
        if available + adj_row["quantity_change"] < 0:
            raise HTTPException(
                status_code=409,
                detail="Adjustment would consume stock reserved for an in-transit transfer",
            )

    new_status = "approved" if payload.approve else "rejected"
    await db.execute(
        text("""
            UPDATE adjustments SET status = :status, second_approver_id = :user_id,
                updated_by = :user_id, updated_at = now()
            WHERE id = :id
        """),
        {"status": new_status, "user_id": str(current_user_id), "id": str(adjustment_id)},
    )

    if payload.approve:
        ledger_id = uuid4()
        await db.execute(
            text("""
                INSERT INTO stock_ledger
                    (id, item_id, batch_id, transaction_type, quantity,
                     reference_type, reference_id, performed_by, reason)
                VALUES
                    (:id, :item_id, :batch_id, 'adjustment', :qty,
                     'adjustments', :adjustment_id, :user_id, :reason)
            """),
            {
                "id": str(ledger_id), "item_id": str(adj_row["item_id"]),
                "batch_id": str(adj_row["batch_id"]), "qty": adj_row["quantity_change"],
                "adjustment_id": str(adjustment_id), "user_id": str(current_user_id),
                "reason": adj_row["reason"],
            },
        )

    await write_audit_log(
        db, facility_id=facility_id, user_id=current_user_id,
        action="approve" if payload.approve else "reject",
        resource_type="adjustments", resource_id=adjustment_id,
        new_value={"reason": payload.reason},
    )

    return AdjustmentOut(
        id=adjustment_id, item_id=adj_row["item_id"], batch_id=adj_row["batch_id"],
        quantity_change=adj_row["quantity_change"], reason=adj_row["reason"],
        first_approver_id=adj_row["first_approver_id"], second_approver_id=current_user_id,
        status=new_status,
    )

async def get_expiry_tracker(
    db: AsyncSession,
    *,
    facility_id: UUID,
    stock_location_id: UUID | None,
    threshold_days: int,
) -> ExpiryTrackerResponse:
    where = ["sl.facility_id = :facility_id", "ib.quantity > 0"]
    params: dict = {
        "facility_id": str(facility_id),
        "threshold_days": threshold_days,
    }
    if stock_location_id is not None:
        where.append("ib.stock_location_id = :stock_location_id")
        params["stock_location_id"] = str(stock_location_id)

    where_clause = " AND ".join(where)

    rows = (
        await db.execute(
            text(f"""
                SELECT
                    ib.id AS batch_id, ib.item_id, ii.name AS item_name,
                    ib.batch_number, ib.expiry_date, ib.quantity,
                    ib.stock_location_id, sl.name AS stock_location_name,
                    (ib.expiry_date - (now() AT TIME ZONE fac.timezone)::date) AS days_to_expiry
                FROM inventory_batches ib
                JOIN stock_locations sl ON sl.id = ib.stock_location_id
                JOIN facilities fac ON fac.id = sl.facility_id
                JOIN inventory_items ii ON ii.id = ib.item_id
                WHERE {where_clause}
                    AND (ib.expiry_date - (now() AT TIME ZONE fac.timezone)::date) <= :threshold_days
                ORDER BY ib.expiry_date ASC
            """),
            params,
        )
    ).mappings().all()

    return ExpiryTrackerResponse(
        threshold_days=threshold_days,
        items=[
            ExpiringBatch(
                batch_id=r["batch_id"], item_id=r["item_id"], item_name=r["item_name"],
                batch_number=r["batch_number"], expiry_date=r["expiry_date"].isoformat(),
                days_to_expiry=r["days_to_expiry"], quantity=r["quantity"],
                stock_location_id=r["stock_location_id"],
                stock_location_name=r["stock_location_name"],
            )
            for r in rows
        ],
    )


async def list_adjustment_candidates(
    db: AsyncSession, *, facility_id: UUID, exclude_user_id: UUID, search: str | None = None,
    witness: bool = False,
) -> ApproverCandidateListOut:
    """Colleagues this pharmacist may nominate as first approver.

    Scoped, self-excluding and active-only, because each of those is a rule the
    write path already enforces and a picker that offers a name the server will
    then refuse is worse than an empty one.

    Only those who run the store or answer for a department. The list used to
    hold every login of the hospital, so a patient or an auditor could be named
    as the approver of a write-off. Keycloak holds the roles; the answer is
    cached for a minute, so typing in the search box does not ask it again.
    ``witness`` lists who may witness a controlled drug instead: a nurse or a
    doctor beside the counter does that, but approves no stock.
    """
    sql = """
        SELECT id, full_name, designation
        FROM users
        WHERE facility_id = :facility_id
          AND id <> :exclude_user_id
          AND is_active = true
          AND keycloak_sub = ANY(:approvers)
    """
    params: dict[str, object] = {
        "facility_id": str(facility_id),
        "exclude_user_id": str(exclude_user_id),
        "approvers": sorted(
            await (directory.controlled_drug_witness_subs() if witness else directory.stock_approver_subs())
        ),
    }
    if search and search.strip():
        # Matches the columns GET /users searches, minus employee_id: a
        # pharmacist picking an approver knows a name, not a payroll number.
        sql += " AND (full_name ILIKE :term ESCAPE '\\' OR username ILIKE :term ESCAPE '\\')"
        params["term"] = f"%{_escape_like(search.strip())}%"
    sql += " ORDER BY full_name LIMIT 10"

    rows = (await db.execute(text(sql), params)).mappings().all()
    return ApproverCandidateListOut(items=[ApproverCandidateOut(**dict(r)) for r in rows])


async def list_suppliers(
    db: AsyncSession, *, facility_id: UUID, include_inactive: bool = False
) -> SupplierListOut:
    """Suppliers for one facility, name-ordered.

    Ordered by name rather than created_at: this feeds a picker, and a clerk
    looking for "Cipla" scans alphabetically, not by when the account was set up.
    """
    sql = """
        SELECT id, name, contact_info, is_active
        FROM suppliers
        WHERE facility_id = :facility_id
    """
    if not include_inactive:
        sql += " AND is_active = true"
    sql += " ORDER BY name"

    rows = (await db.execute(text(sql), {"facility_id": str(facility_id)})).mappings().all()
    return SupplierListOut(items=[SupplierOut(**dict(r)) for r in rows])


async def list_stock_locations(db: AsyncSession, *, facility_id: UUID) -> StockLocationListOut:
    """Stock locations for one facility.

    No is_active column on this table, so nothing to filter — a location that
    should no longer receive stock has to be handled by removing it, which is a
    gap worth noting rather than papering over with a filter that has no column
    behind it.
    """
    rows = (
        await db.execute(
            text("""
                SELECT id, name, location_type, department_id
                FROM stock_locations
                WHERE facility_id = :facility_id
                ORDER BY name
            """),
            {"facility_id": str(facility_id)},
        )
    ).mappings().all()
    return StockLocationListOut(items=[StockLocationOut(**dict(r)) for r in rows])


# -- Procurement read side ---------------------------------------------------

async def list_grns(
    db: AsyncSession, *, facility_id: UUID, status: str | None = None
) -> GrnListOut:
    """Goods receipts for this facility, newest first.

    `grn.facility_id` is a real column, so this scopes directly. The lines come
    along: whoever verifies a receipt has to see the item, batch, expiry and
    quantity they vouch for, not "1 line".
    """
    rows = (
        await db.execute(
            text("""
                SELECT g.id, g.supplier_id, g.purchase_order_id, s.name AS supplier_name,
                       g.invoice_number, g.received_date, g.status,
                       g.created_by, COALESCE(u.full_name, u.username) AS created_by_name,
                       COUNT(gi.id) AS line_count, g.created_at, g.updated_at
                FROM grn g
                JOIN suppliers s ON s.id = g.supplier_id
                LEFT JOIN users u ON u.id = g.created_by
                LEFT JOIN grn_items gi ON gi.grn_id = g.id
                WHERE g.facility_id = :facility_id
                  AND (CAST(:status AS text) IS NULL OR g.status = CAST(:status AS text))
                GROUP BY g.id, s.name, u.full_name, u.username
                ORDER BY g.received_date DESC, g.created_at DESC
                LIMIT 200
            """),
            {"facility_id": str(facility_id), "status": status},
        )
    ).mappings().all()
    lines: dict[UUID, list[GrnListLine]] = {}
    if rows:
        found = await db.execute(
            text("""
                SELECT gi.grn_id, i.name AS item_name, gi.batch_number, gi.expiry_date, gi.quantity
                FROM grn_items gi
                JOIN inventory_items i ON i.id = gi.item_id
                WHERE gi.grn_id IN :ids
                ORDER BY i.name, gi.batch_number
            """).bindparams(bindparam("ids", expanding=True)),
            {"ids": [r["id"] for r in rows]},
        )
        for line in found.mappings():
            lines.setdefault(line["grn_id"], []).append(
                GrnListLine(**{k: v for k, v in line.items() if k != "grn_id"})
            )
    return GrnListOut(items=[GrnListItem(**dict(r), items=lines.get(r["id"], [])) for r in rows])


async def list_indents(
    db: AsyncSession,
    *,
    facility_id: UUID,
    status: str | None = None,
    department_id: UUID | None = None,
) -> IndentListOut:
    """Department indents for this facility (department-scoped for HODs)."""
    rows = (
        await db.execute(
            text("""
                SELECT i.id, i.department_id, d.name AS department_name,
                       d.name_hi AS department_name_hi,
                       i.status, i.approved_by, COALESCE(u.full_name, u.username) AS approved_by_name,
                       i.decision_reason, i.created_by, COALESCE(c.full_name, c.username) AS created_by_name,
                       COUNT(ii.id) AS line_count, i.created_at
                FROM indents i
                JOIN departments d ON d.id = i.department_id
                LEFT JOIN users u ON u.id = i.approved_by
                LEFT JOIN users c ON c.id = i.created_by
                LEFT JOIN indent_items ii ON ii.indent_id = i.id
                WHERE i.facility_id = :facility_id
                  AND (CAST(:status AS text) IS NULL OR i.status = CAST(:status AS text))
                  AND (CAST(:department_id AS uuid) IS NULL OR i.department_id = CAST(:department_id AS uuid))
                GROUP BY i.id, d.name, d.name_hi, u.full_name, u.username, c.full_name, c.username
                ORDER BY i.created_at DESC
                LIMIT 200
            """),
            {
                "facility_id": str(facility_id),
                "status": status,
                "department_id": str(department_id) if department_id else None,
            },
        )
    ).mappings().all()
    indent_ids = [str(r["id"]) for r in rows]
    items_by_indent: dict[str, list[IndentListLineItem]] = {}
    if indent_ids:
        placeholders = ", ".join(f":id_{idx}" for idx in range(len(indent_ids)))
        id_params = {f"id_{idx}": val for idx, val in enumerate(indent_ids)}
        line_rows = (
            await db.execute(
                text(f"""
                    SELECT ii.id, ii.indent_id, ii.item_id, inv.name AS item_name,
                           ii.quantity_requested
                    FROM indent_items ii
                    JOIN inventory_items inv ON inv.id = ii.item_id
                    WHERE ii.indent_id IN ({placeholders})
                    ORDER BY inv.name ASC, ii.id ASC
                """),
                id_params,
            )
        ).mappings().all()
        for lr in line_rows:
            items_by_indent.setdefault(str(lr["indent_id"]), []).append(
                IndentListLineItem(
                    id=lr["id"],
                    item_id=lr["item_id"],
                    item_name=lr["item_name"],
                    quantity_requested=lr["quantity_requested"],
                )
            )
    return IndentListOut(
        items=[
            IndentListItem(**dict(r), items=items_by_indent.get(str(r["id"]), []))
            for r in rows
        ]
    )


async def list_adjustments(
    db: AsyncSession, *, facility_id: UUID, status: str | None = None
) -> AdjustmentListOut:
    """Stock adjustments awaiting or carrying signatures.

    Every name is joined server-side. A second approver is being asked to
    certify that a discrepancy is real, and "adjust -40 of 3f2a…" is not
    something anyone can meaningfully certify. quantity_on_hand comes along for
    the same reason: writing off 40 units from a batch of 45 is a different
    claim from writing off 40 from a batch of 4,000.
    """
    rows = (
        await db.execute(
            text("""
                SELECT a.id, a.item_id, ii.name AS item_name,
                       a.batch_id, ib.batch_number, ib.expiry_date,
                       a.quantity_change, ib.quantity AS quantity_on_hand,
                       a.reason, a.status,
                       a.created_by, cu.full_name AS created_by_name,
                       a.first_approver_id, f.full_name AS first_approver_name,
                       a.second_approver_id, sa.full_name AS second_approver_name,
                       a.created_at
                FROM adjustments a
                JOIN inventory_items ii ON ii.id = a.item_id
                JOIN inventory_batches ib ON ib.id = a.batch_id
                JOIN users cu ON cu.id = a.created_by
                JOIN users f ON f.id = a.first_approver_id
                LEFT JOIN users sa ON sa.id = a.second_approver_id
                WHERE a.facility_id = :facility_id
                  AND (CAST(:status AS text) IS NULL OR a.status = CAST(:status AS text))
                ORDER BY a.created_at DESC
                LIMIT 200
            """),
            {"facility_id": str(facility_id), "status": status},
        )
    ).mappings().all()
    return AdjustmentListOut(items=[AdjustmentListItem(**dict(r)) for r in rows])


# ---------------- HD-24: PHARMACY STOCK RETURNS & QUARANTINE DISPOSITION ----------------


async def list_patient_dispensed_items(
    db: AsyncSession,
    *,
    facility_id: UUID,
    patient_id: UUID,
) -> PatientDispensedItemListOut:
    """Return medicines actually dispensed to a patient at this facility with
    remaining returnable quantity so the Medicine Returns UI binds returns to
    real dispense records rather than arbitrary catalogue items."""
    await require_patient_scope(db, patient_id, facility_id)
    from app.orders.models import PrescriptionItem
    from app.pharmacy.models import PharmacyDispenseItem

    disp_rows = (
        await db.execute(
            select(
                PharmacyDispense.id.label("dispense_id"),
                PharmacyDispense.created_at.label("dispensed_at"),
                PharmacyDispenseItem.batch_id,
                PharmacyDispenseItem.quantity_dispensed,
                PharmacyDispenseItem.substitute_item_id,
                PrescriptionItem.medicine_item_id,
                InventoryBatch.item_id.label("batch_item_id"),
                InventoryBatch.batch_number,
                InventoryBatch.expiry_date,
            )
            .join(PharmacyDispense, PharmacyDispense.id == PharmacyDispenseItem.dispense_id)
            .join(Prescription, Prescription.id == PharmacyDispense.prescription_id)
            .outerjoin(PrescriptionItem, PrescriptionItem.id == PharmacyDispenseItem.prescription_item_id)
            .outerjoin(InventoryBatch, InventoryBatch.id == PharmacyDispenseItem.batch_id)
            .where(
                Prescription.patient_id == patient_id,
                Prescription.facility_id == facility_id,
                PharmacyDispense.status != DispenseStatus.CANCELLED,
                PharmacyDispenseItem.quantity_dispensed.is_not(None),
                PharmacyDispenseItem.quantity_dispensed > Decimal("0"),
            )
            .order_by(PharmacyDispense.created_at.desc())
        )
    ).mappings().all()

    grouped: dict[tuple[UUID, UUID, UUID | None], dict[str, object]] = {}
    item_ids: set[UUID] = set()
    for r in disp_rows:
        resolved_item_id = r["batch_item_id"] or r["substitute_item_id"] or r["medicine_item_id"]
        if resolved_item_id is None:
            continue
        item_ids.add(resolved_item_id)
        key = (r["dispense_id"], resolved_item_id, r["batch_id"])
        entry = grouped.setdefault(
            key,
            {
                "dispense_id": r["dispense_id"],
                "item_id": resolved_item_id,
                "batch_id": r["batch_id"],
                "batch_number": r["batch_number"],
                "expiry_date": r["expiry_date"],
                "dispensed_quantity": Decimal("0"),
                "dispensed_at": r["dispensed_at"],
            },
        )
        entry["dispensed_quantity"] = entry["dispensed_quantity"] + (r["quantity_dispensed"] or Decimal("0"))  # type: ignore[operator]

    if not grouped:
        return PatientDispensedItemListOut(items=[])

    item_names = dict(
        (
            await db.execute(
                select(InventoryItem.id, InventoryItem.name).where(InventoryItem.id.in_(item_ids))
            )
        ).all()
    )
    ret_rows = (
        await db.execute(
            select(
                PharmacyReturn.dispense_id,
                PharmacyReturn.item_id,
                PharmacyReturn.batch_id,
                sa_func.coalesce(sa_func.sum(PharmacyReturn.quantity), Decimal("0")).label("qty"),
            )
            .where(
                PharmacyReturn.facility_id == facility_id,
                PharmacyReturn.patient_id == patient_id,
            )
            .group_by(PharmacyReturn.dispense_id, PharmacyReturn.item_id, PharmacyReturn.batch_id)
        )
    ).mappings().all()
    returned_by_disp_item: dict[tuple[UUID | None, UUID], Decimal] = {}
    returned_by_item: dict[UUID, Decimal] = {}
    for rr in ret_rows:
        returned_by_disp_item[(rr["dispense_id"], rr["item_id"])] = (
            returned_by_disp_item.get((rr["dispense_id"], rr["item_id"]), Decimal("0"))
            + rr["qty"]
        )
        returned_by_item[rr["item_id"]] = (
            returned_by_item.get(rr["item_id"], Decimal("0")) + rr["qty"]
        )

    out: list[PatientDispensedItemOut] = []
    for entry in grouped.values():
        disp_id = entry["dispense_id"]  # type: ignore[assignment]
        item_id = entry["item_id"]  # type: ignore[assignment]
        disp_qty = entry["dispensed_quantity"]  # type: ignore[assignment]
        ret_qty = returned_by_disp_item.get((disp_id, item_id), Decimal("0")) + returned_by_disp_item.get((None, item_id), Decimal("0"))
        ret_qty = min(ret_qty, disp_qty)
        returnable = max(disp_qty - ret_qty, Decimal("0"))
        if returnable <= Decimal("0"):
            continue
        out.append(
            PatientDispensedItemOut(
                dispense_id=disp_id,
                item_id=item_id,
                item_name=item_names.get(item_id, str(item_id)),
                batch_id=entry["batch_id"],  # type: ignore[arg-type]
                batch_number=entry["batch_number"],  # type: ignore[arg-type]
                expiry_date=entry["expiry_date"],  # type: ignore[arg-type]
                dispensed_quantity=disp_qty,
                returned_quantity=ret_qty,
                returnable_quantity=returnable,
                dispensed_at=entry["dispensed_at"],  # type: ignore[arg-type]
            )
        )
    return PatientDispensedItemListOut(items=out)


async def _check_patient_return(db: AsyncSession, *, facility_id: UUID, payload: PharmacyReturnCreate) -> None:
    """A patient can return no more than the pharmacy gave them."""
    from app.orders.models import PrescriptionItem
    from app.pharmacy.models import PharmacyDispenseItem

    # One return at a time for a patient. Each request adds up earlier returns
    # before writing its own, so requests sent together all saw the same total:
    # five of six returns of 40 were accepted against 100 dispensed. NO KEY
    # UPDATE does not block other work that only refers to this patient.
    await db.execute(
        select(Patient.id).where(Patient.id == payload.patient_id).with_for_update(key_share=True)
    )

    if payload.dispense_id:
        dispense = (await db.execute(select(PharmacyDispense.id)
            .join(Prescription, Prescription.id == PharmacyDispense.prescription_id)
            .where(PharmacyDispense.id == payload.dispense_id,
                   Prescription.patient_id == payload.patient_id,
                   Prescription.facility_id == facility_id))).scalar_one_or_none()
        if dispense is None:
            raise HTTPException(404, "Dispense not found for this patient")
        dispensed_qty = (
            await db.execute(
                select(sa_func.coalesce(sa_func.sum(PharmacyDispenseItem.quantity_dispensed), Decimal("0")))
                .outerjoin(PrescriptionItem, PrescriptionItem.id == PharmacyDispenseItem.prescription_item_id)
                .outerjoin(InventoryBatch, InventoryBatch.id == PharmacyDispenseItem.batch_id)
                .where(
                    PharmacyDispenseItem.dispense_id == payload.dispense_id,
                    (InventoryBatch.item_id == payload.item_id)
                    | (PrescriptionItem.medicine_item_id == payload.item_id)
                    | (PharmacyDispenseItem.substitute_item_id == payload.item_id),
                )
            )
        ).scalar_one()
        if dispensed_qty <= Decimal("0"):
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "item_not_dispensed",
                    "message": "This medicine was not dispensed on the selected dispense record.",
                },
            )
        already_returned = (
            await db.execute(
                select(sa_func.coalesce(sa_func.sum(PharmacyReturn.quantity), Decimal("0")))
                .where(
                    PharmacyReturn.dispense_id == payload.dispense_id,
                    PharmacyReturn.item_id == payload.item_id,
                )
            )
        ).scalar_one()
        if (already_returned + payload.quantity) > dispensed_qty:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "return_exceeds_dispensed",
                    "message": (
                        f"Return quantity ({payload.quantity}) plus prior returns ({already_returned}) "
                        f"exceeds dispensed quantity ({dispensed_qty})."
                    ),
                },
            )
    # The patient's overall total applies as well. A return that names no
    # dispense is invisible to the check above, so it could be repeated by
    # naming one.
    total_dispensed = (
        await db.execute(
            select(sa_func.coalesce(sa_func.sum(PharmacyDispenseItem.quantity_dispensed), Decimal("0")))
            .join(PharmacyDispense, PharmacyDispense.id == PharmacyDispenseItem.dispense_id)
            .join(Prescription, Prescription.id == PharmacyDispense.prescription_id)
            .outerjoin(PrescriptionItem, PrescriptionItem.id == PharmacyDispenseItem.prescription_item_id)
            .outerjoin(InventoryBatch, InventoryBatch.id == PharmacyDispenseItem.batch_id)
            .where(
                Prescription.patient_id == payload.patient_id,
                Prescription.facility_id == facility_id,
                PharmacyDispense.status != DispenseStatus.CANCELLED,
                (InventoryBatch.item_id == payload.item_id)
                | (PrescriptionItem.medicine_item_id == payload.item_id)
                | (PharmacyDispenseItem.substitute_item_id == payload.item_id),
            )
        )
    ).scalar_one()
    if total_dispensed <= Decimal("0"):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "item_never_dispensed",
                "message": "Cannot record a return because this medicine was never dispensed to this patient.",
            },
        )
    total_returned = (
        await db.execute(
            select(sa_func.coalesce(sa_func.sum(PharmacyReturn.quantity), Decimal("0")))
            .where(
                PharmacyReturn.facility_id == facility_id,
                PharmacyReturn.patient_id == payload.patient_id,
                PharmacyReturn.item_id == payload.item_id,
            )
        )
    ).scalar_one()
    if (total_returned + payload.quantity) > total_dispensed:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "return_exceeds_dispensed",
                "message": (
                    f"Return quantity ({payload.quantity}) plus prior returns ({total_returned}) "
                    f"exceeds total dispensed quantity ({total_dispensed})."
                ),
            },
        )


async def list_return_wards(db: AsyncSession, *, facility_id: UUID) -> list[ReturnWardOut]:
    rows = (
        await db.execute(
            select(Ward.id, Ward.name, Ward.name_hi, Department.name.label("department_name"),
                   Department.name_hi.label("department_name_hi"))
            .outerjoin(Department, Department.id == Ward.department_id)
            .where(Ward.facility_id == facility_id, Ward.is_active.is_(True))
            .order_by(Ward.name)
        )
    ).mappings().all()
    return [ReturnWardOut(**dict(r)) for r in rows]


async def _ward_department(db: AsyncSession, *, facility_id: UUID, ward_id: UUID) -> UUID | None:
    ward = (
        await db.execute(select(Ward.id, Ward.department_id).where(Ward.id == ward_id, Ward.facility_id == facility_id))
    ).first()
    if ward is None:
        raise HTTPException(status_code=404, detail="Ward not found")
    return ward.department_id


async def list_ward_issued_items(db: AsyncSession, *, facility_id: UUID, ward_id: UUID) -> WardIssuedItemListOut:
    """What the pharmacy issued to this ward's department and has not had back.

    Indents are raised by department, so wards that share one share the total.
    """
    department_id = await _ward_department(db, facility_id=facility_id, ward_id=ward_id)
    if department_id is None:
        return WardIssuedItemListOut(items=[])
    issued = (
        await db.execute(
            select(
                StockLedger.item_id,
                InventoryItem.name.label("item_name"),
                StockLedger.batch_id,
                InventoryBatch.batch_number,
                InventoryBatch.expiry_date,
                sa_func.sum(-StockLedger.quantity).label("issued"),
                sa_func.max(StockLedger.created_at).label("last_issued_at"),
            )
            .join(Indent, Indent.id == StockLedger.reference_id)
            .join(InventoryItem, InventoryItem.id == StockLedger.item_id)
            .join(InventoryBatch, InventoryBatch.id == StockLedger.batch_id)
            .where(
                StockLedger.reference_type == "indent",
                StockLedger.transaction_type == "issue",
                Indent.facility_id == facility_id,
                Indent.department_id == department_id,
            )
            .group_by(StockLedger.item_id, InventoryItem.name, StockLedger.batch_id,
                      InventoryBatch.batch_number, InventoryBatch.expiry_date)
            .order_by(InventoryItem.name, InventoryBatch.expiry_date)
        )
    ).mappings().all()
    returned = dict(
        (
            await db.execute(
                select(PharmacyReturn.batch_id, sa_func.sum(PharmacyReturn.quantity))
                .join(Ward, Ward.id == PharmacyReturn.ward_id)
                .where(PharmacyReturn.facility_id == facility_id, Ward.department_id == department_id)
                .group_by(PharmacyReturn.batch_id)
            )
        ).tuples().all()
    )
    items = []
    for row in issued:
        back = returned.get(row["batch_id"], Decimal("0"))
        if row["issued"] <= back:
            continue
        items.append(WardIssuedItemOut(
            item_id=row["item_id"], item_name=row["item_name"], batch_id=row["batch_id"],
            batch_number=row["batch_number"], expiry_date=row["expiry_date"], issued_quantity=row["issued"],
            returned_quantity=back, returnable_quantity=row["issued"] - back, last_issued_at=row["last_issued_at"],
        ))
    return WardIssuedItemListOut(items=items)


async def _check_ward_return(db: AsyncSession, *, facility_id: UUID, payload: PharmacyReturnCreate) -> UUID | None:
    """A ward can return no more than was issued to its department.

    Returns the batch on the department's own shelf that the units leave, when
    the department has one.
    """
    assert payload.ward_id is not None
    department_id = await _ward_department(db, facility_id=facility_id, ward_id=payload.ward_id)
    if department_id is None:
        raise HTTPException(422, detail={
            "code": "ward_has_no_department",
            "message": "This ward has no department, so no stock was issued to it. Ask an administrator to set it.",
        })
    # One return at a time for a department, for the same reason as for a patient.
    await db.execute(select(Department.id).where(Department.id == department_id).with_for_update(key_share=True))
    issued = await list_ward_issued_items(db, facility_id=facility_id, ward_id=payload.ward_id)
    line = next((i for i in issued.items if (i.item_id, i.batch_id) == (payload.item_id, payload.batch_id)), None)
    if line is None:
        raise HTTPException(422, detail={
            "code": "item_not_issued_to_ward",
            "message": "This batch was not issued to the ward's department, or all of it has already come back.",
        })
    if payload.quantity > line.returnable_quantity:
        raise HTTPException(422, detail={
            "code": "return_exceeds_issued",
            "message": (
                f"The ward can return at most {line.returnable_quantity.normalize():f} of this batch: "
                f"{line.issued_quantity.normalize():f} issued, {line.returned_quantity.normalize():f} already returned."
            ),
        })
    shelf = (
        await db.execute(
            select(InventoryBatch.id, (InventoryBatch.quantity - InventoryBatch.reserved_quantity).label("free"))
            .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id)
            .where(
                StockLocation.facility_id == facility_id,
                StockLocation.department_id == department_id,
                InventoryBatch.item_id == payload.item_id,
                InventoryBatch.batch_number == line.batch_number,
                InventoryBatch.id != payload.batch_id,
            )
            .order_by(StockLocation.created_at)
            .limit(1)
            .with_for_update(of=InventoryBatch)
        )
    ).first()
    if shelf is None:
        return None
    if payload.quantity > shelf.free:
        raise HTTPException(409, detail={
            "code": "not_on_ward_shelf",
            "message": f"Only {shelf.free.normalize():f} of this batch is left in the department's stock.",
        })
    return shelf.id


async def create_pharmacy_return(
    db: AsyncSession,
    *,
    facility_id: UUID,
    user_id: UUID,
    payload: PharmacyReturnCreate,
) -> PharmacyReturnOut:
    """Process a patient/ward medicine return with resalable vs quarantine/damaged disposition."""
    if payload.disposition == "resalable" and payload.batch_id is None:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "batch_required_for_resalable",
                "message": "Select a batch to restock a resalable return.",
            },
        )

    ward_shelf_batch_id = None
    if payload.ward_id is not None:
        ward_shelf_batch_id = await _check_ward_return(db, facility_id=facility_id, payload=payload)
    else:
        await require_patient_scope(db, payload.patient_id, facility_id)
        await _check_patient_return(db, facility_id=facility_id, payload=payload)

    # 1. Validate inventory item
    item_res = (
        await db.execute(
            select(InventoryItem.id, InventoryItem.name).where(InventoryItem.id == payload.item_id)
        )
    ).first()
    if not item_res:
        raise HTTPException(status_code=404, detail="Inventory item not found")
    item_name = item_res.name

    # 2. Validate batch if provided
    batch_number = None
    if payload.batch_id:
        batch_res = (
            await db.execute(
                select(InventoryBatch.id, InventoryBatch.batch_number, InventoryBatch.quantity)
                .join(StockLocation, StockLocation.id == InventoryBatch.stock_location_id).where(
                    InventoryBatch.id == payload.batch_id, InventoryBatch.item_id == payload.item_id,
                    StockLocation.facility_id == facility_id,
                )
            )
        ).first()
        if not batch_res:
            raise HTTPException(status_code=404, detail="Inventory batch not found")
        batch_number = batch_res.batch_number

    # 3. Insert into pharmacy_returns
    return_id = uuid4()
    return_obj = PharmacyReturn(
        id=return_id,
        facility_id=facility_id,
        patient_id=payload.patient_id,
        ward_id=payload.ward_id,
        dispense_id=payload.dispense_id,
        item_id=payload.item_id,
        batch_id=payload.batch_id,
        quantity=payload.quantity,
        return_reason=payload.return_reason,
        disposition=payload.disposition,
        status="completed",
        returned_by=user_id,
    )
    db.add(return_obj)
    await db.flush()

    # 4. Stock Ledger & Batch Update:
    # A returned medicine must NEVER automatically become usable stock unless explicitly verified resalable!
    # On PostgreSQL, trg_stock_ledger_apply_to_batch updates inventory_batches.quantity when
    # stock_ledger.batch_id IS NOT NULL, and trg_inventory_batches_guard_quantity forbids
    # direct UPDATEs. Only non-PostgreSQL (SQLite unit tests) apply the manual UPDATE.
    is_postgres = db.bind is not None and db.bind.dialect.name == "postgresql"
    ledger_id = uuid4()
    if payload.disposition == "resalable":
        ledger_entry = StockLedger(
            id=ledger_id,
            item_id=payload.item_id,
            batch_id=payload.batch_id,
            transaction_type="return",
            quantity=payload.quantity,
            reference_type="pharmacy_return",
            reference_id=return_id,
            performed_by=user_id,
            reason=f"Returned to stock (resalable): {payload.return_reason}",
        )
        db.add(ledger_entry)
        if ward_shelf_batch_id is not None:
            # The indent moved this stock onto the ward's own shelf, so it
            # leaves there as it comes back to the pharmacy.
            db.add(StockLedger(
                id=uuid4(),
                item_id=payload.item_id,
                batch_id=ward_shelf_batch_id,
                transaction_type="transfer",
                quantity=-payload.quantity,
                reference_type="pharmacy_return",
                reference_id=return_id,
                performed_by=user_id,
                reason=f"Returned by the ward: {payload.return_reason}",
            ))
        if not is_postgres and payload.batch_id:
            await db.execute(
                update(InventoryBatch)
                .where(InventoryBatch.id == payload.batch_id)
                .values(quantity=InventoryBatch.quantity + payload.quantity)
            )
    else:
        # Quarantine / damaged / expired: Isolated write-off. batch_id MUST be NULL on
        # stock_ledger so the trigger does not double-deduct good shelf stock from a batch
        # whose units were already deducted at dispense time. A ward with its own shelf
        # still holds the units there, so that is where they are written off.
        batch_tag = f" [batch {batch_number}]" if batch_number else ""
        ledger_entry = StockLedger(
            id=ledger_id,
            item_id=payload.item_id,
            batch_id=ward_shelf_batch_id,
            transaction_type="write_off",
            quantity=-payload.quantity,
            reference_type="pharmacy_return",
            reference_id=return_id,
            performed_by=user_id,
            reason=f"Quarantined/Damaged return ({payload.disposition}){batch_tag}: {payload.return_reason}",
        )
        db.add(ledger_entry)

    # 5. Audit log
    await write_audit_log(
        db,
        facility_id=facility_id,
        user_id=user_id,
        action="return",
        resource_type="pharmacy_returns",
        resource_id=return_id,
        new_value={
            **({"patient_id": str(payload.patient_id)} if payload.patient_id else {"ward_id": str(payload.ward_id)}),
            "item_id": str(payload.item_id),
            "quantity": str(payload.quantity),
            "disposition": payload.disposition,
            "return_reason": payload.return_reason,
        },
    )
    await db.flush()

    return PharmacyReturnOut(
        id=return_obj.id,
        facility_id=return_obj.facility_id,
        patient_id=return_obj.patient_id,
        ward_id=return_obj.ward_id,
        dispense_id=return_obj.dispense_id,
        item_id=return_obj.item_id,
        batch_id=return_obj.batch_id,
        quantity=return_obj.quantity,
        return_reason=return_obj.return_reason,
        disposition=return_obj.disposition,
        status=return_obj.status,
        returned_by=return_obj.returned_by,
        created_at=return_obj.created_at,
        item_name=item_name,
        batch_number=batch_number,
    )


async def list_pharmacy_returns(
    db: AsyncSession,
    *,
    facility_id: UUID,
    disposition: str | None = None,
    patient_id: UUID | None = None,
) -> PharmacyReturnListOut:
    """List pharmacy returns for the facility."""
    stmt = (
        select(
            PharmacyReturn.id,
            PharmacyReturn.facility_id,
            PharmacyReturn.patient_id,
            Patient.full_name.label("patient_name"),
            Patient.uhid.label("patient_uhid"),
            PharmacyReturn.ward_id,
            Ward.name.label("ward_name"),
            Ward.name_hi.label("ward_name_hi"),
            PharmacyReturn.dispense_id,
            PharmacyReturn.item_id,
            PharmacyReturn.batch_id,
            PharmacyReturn.quantity,
            PharmacyReturn.return_reason,
            PharmacyReturn.disposition,
            PharmacyReturn.status,
            PharmacyReturn.returned_by,
            PharmacyReturn.created_at,
            InventoryItem.name.label("item_name"),
            InventoryBatch.batch_number.label("batch_number"),
        )
        .join(InventoryItem, InventoryItem.id == PharmacyReturn.item_id)
        .outerjoin(InventoryBatch, InventoryBatch.id == PharmacyReturn.batch_id)
        .outerjoin(Patient, Patient.id == PharmacyReturn.patient_id)
        .outerjoin(Ward, Ward.id == PharmacyReturn.ward_id)
        .where(PharmacyReturn.facility_id == facility_id)
    )
    if disposition:
        stmt = stmt.where(PharmacyReturn.disposition == disposition)
    if patient_id:
        stmt = stmt.where(PharmacyReturn.patient_id == patient_id)

    stmt = stmt.order_by(PharmacyReturn.created_at.desc()).limit(200)
    res = await db.execute(stmt)
    rows = res.mappings().all()

    items = [PharmacyReturnOut(**dict(r)) for r in rows]
    return PharmacyReturnListOut(items=items, total=len(items))
