"""Patient identity logic — UHID generation (B2-W1-02).

UHID format: IN-STATE-FACILITY-YEAR-SEQ-CHECKDIGIT
Example:     IN-RJ-JPR001-2026-000042-7

Per schema-conventions.md §2.2: sequence numbers come from a real Postgres
SEQUENCE, one per facility+year (seq_uhid_<facility_code>_<year>), never
MAX(col)+1. Sequences are atomic under concurrency by construction — no
advisory lock needed, and no serialization of concurrent registrations.
"""
from __future__ import annotations

import re
import uuid
from datetime import UTC, date, datetime
from typing import TYPE_CHECKING

from sqlalchemy import and_, case, false, func, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.actions import AuditAction
from app.audit.service import audited_mutation
from app.common.patient_scope import facility_today
from app.common.security import (
    aadhaar_blind_index,
    aadhaar_blind_indexes_all_versions,
    current_aes_key_version,
    current_hmac_key_version,
    encrypt_pii,
)
from app.patients.models import (
    Patient,
    PatientIdentifier,
    PatientMergeLog,
    PatientPortalBinding,
)
from app.patients.schemas import ADULT_AGE_YEARS, PATIENT_UPDATE_FIELDS

if TYPE_CHECKING:
    from app.patients.schemas import PatientUpdate

_FACILITY_CODE_RE = re.compile(r"^[A-Za-z0-9_]{1,20}$")


def _identifier_to_checksum_string(uhid_body: str) -> str:
    """Converts an identifier (e.g. 'IN-RJ-JPR001-2026-000042') into a
    digit string for check-digit computation. Letters are mapped to two-digit
    numbers (A=10, B=11, ..., Z=35) so a letter-only typo (e.g. state code
    RJ vs MP) changes the check digit, not just digit-only typos.
    
    This is the IBAN/modulo-97 approach: every character contributes to the
    checksum, so the check digit catches typos anywhere in the identifier."""
    result = []
    for ch in uhid_body.replace("-", ""):  # strip dashes, keep letters and digits
        if ch.isdigit():
            result.append(ch)
        elif ch.isalpha():
            # A/a=10, B/b=11, ..., Z/z=35
            result.append(str(10 + (ord(ch.upper()) - ord('A'))))
        else:
            raise ValueError(f"Invalid character in identifier: {ch!r}")
    return "".join(result)


def compute_check_digit(uhid_body: str) -> str:
    """Computes a Luhn check digit over the full identifier (all letters and
    digits, no dashes), catching typos anywhere: state code, facility code,
    year, or sequence. Letters are mapped to 2-digit numbers (A=10 through
    Z=35) before Luhn is applied."""
    checksum_str = _identifier_to_checksum_string(uhid_body)
    
    total = 0
    reverse_digits = checksum_str[::-1]
    for i, ch in enumerate(reverse_digits):
        n = int(ch)
        if i % 2 == 0:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    check = (10 - (total % 10)) % 10
    return str(check)


def _extract_digits(uhid_without_check_digit: str) -> str:
    """Legacy helper — kept for backward compatibility. Extracts only digit
    characters (deprecated in favor of _identifier_to_checksum_string which
    also maps letters). Used by validate_uhid for the digit-only path."""
    return "".join(ch for ch in uhid_without_check_digit if ch.isdigit())


def validate_uhid(uhid: str) -> bool:
    """Recomputes the check digit over every character in the identifier
    (letters mapped to numbers, excluding the check digit itself) and
    compares. Catches typos anywhere: state code, facility code, year, or
    sequence. A check digit nobody verifies is decoration — this is the
    verifier the generator was missing."""
    if "-" not in uhid:
        return False
    body, _, check_digit = uhid.rpartition("-")
    if not check_digit.isdigit() or len(check_digit) != 1:
        return False
    try:
        recomputed = compute_check_digit(body)
    except ValueError:
        # Invalid character in the body
        return False
    return recomputed == check_digit


def _current_year_for_facility(facility_timezone: str) -> int:
    """Derives the current year in the facility's local timezone.

    Using UTC .year means patients registered between 00:00 and 05:30 IST
    on 1 January get last year's UHID — wrong forever, and they land on a
    different sequence (seq_uhid_<fac>_<wrong_year>). Schema doc rule:
    business dates must use facilities.timezone, never UTC directly.
    """
    import zoneinfo
    tz = zoneinfo.ZoneInfo(facility_timezone)
    return datetime.now(tz).year


def _sequence_name(facility_code: str, year: int) -> str:
    """seq_uhid_<facility_code>_<year>, matching schema-conventions.md §2.2's
    naming example. facility_code is validated against a strict charset
    before being interpolated into DDL — CREATE SEQUENCE cannot take the
    name as a bind parameter, so this validation is the only thing standing
    between a malformed facility.code and SQL injection into a DDL string."""
    if not _FACILITY_CODE_RE.match(facility_code):
        raise ValueError(f"facility_code contains invalid characters: {facility_code!r}")
    return f"seq_uhid_{facility_code.lower()}_{year}"


async def _next_sequence(db: AsyncSession, facility_code: str, year: int) -> int:
    """Advance and return the next value from this facility+year UHID sequence.

    Sequences are pre-created at facility-insert time (Facility after_insert
    event in app/users/models.py) and for existing facilities by migration 0006.
    No DDL runs here — CREATE SEQUENCE inside a request path is not safe under
    concurrent first-registrations (IF NOT EXISTS is not atomic in Postgres).

    The except branch is a last-resort fallback for dev/test environments or
    facilities that predate the after_insert hook. It catches only
    undefined_object (pgcode 42P01) so genuine errors still surface.
    """
    from sqlalchemy.exc import ProgrammingError

    seq_name = _sequence_name(facility_code, year)
    try:
        # A missing relation aborts the current PostgreSQL transaction. Keep
        # the optimistic nextval inside a savepoint so the dev/test fallback
        # below can still execute CREATE SEQUENCE in a usable outer
        # transaction. Catching ProgrammingError without the savepoint leaves
        # the session in InFailedSQLTransaction until the request rolls back.
        async with db.begin_nested():
            result = await db.execute(
                text("SELECT nextval(:seq_name)"), {"seq_name": seq_name}
            )
        return result.scalar()
    except ProgrammingError as exc:
        pgcode = getattr(getattr(exc, "orig", None), "pgcode", None)
        if pgcode != "42P01":  # 42P01 = undefined_object
            raise
        # Sequence missing — create and retry once (dev/test fallback only).
        await db.execute(text(f'CREATE SEQUENCE IF NOT EXISTS "{seq_name}"'))
        result = await db.execute(
            text("SELECT nextval(:seq_name)"), {"seq_name": seq_name}
        )
        return result.scalar()


async def generate_uhid(db: AsyncSession, state_code: str, facility_code: str, facility_timezone: str = "Asia/Kolkata") -> str:
    year = _current_year_for_facility(facility_timezone)
    next_seq = await _next_sequence(db, facility_code, year)
    seq_str = str(next_seq).zfill(6)
    # Check digit now covers every digit in the identifier (should-fix, PR
    # review), not just the sequence — a mistyped facility/state no longer
    # passes validation. IN/state/facility/year/seq are all fixed at this
    # point in the flow, so building the body first and extracting from it
    # keeps this in sync with validate_uhid() by construction.
    body = f"IN-{state_code}-{facility_code}-{year}-{seq_str}"
    check_digit = compute_check_digit(body)

    return f"{body}-{check_digit}"

def build_aadhaar_identifier(
    patient_id: uuid.UUID, aadhaar_number: str, captured_by: uuid.UUID,
) -> PatientIdentifier:
    """Builds (does not add/commit) the patient_identifiers row for Aadhaar.
    Caller adds it to the same session/transaction as the patient insert."""
    # HMAC and AES keys rotate independently (PR review blocker 7) — the
    # stored key_version column tracks the HMAC version specifically, since
    # that's what duplicate-check lookups depend on. AES decryption doesn't
    # need this column at all: it reads its own version byte from the
    # ciphertext blob (see security.py decrypt_pii).
    hmac_version = current_hmac_key_version()
    aes_version = current_aes_key_version()
    # Should-fix (PR review): bind the ciphertext to this row so a blob
    # copied from another patient's identifier can't decrypt cleanly here.
    # patient_id is already known (caller generates it before calling this),
    # identifier_type is always "aadhaar" for this function specifically.
    aad = f"{patient_id}:aadhaar".encode()
    return PatientIdentifier(
        patient_id=patient_id,
        identifier_type="aadhaar",
        identifier_value_encrypted=encrypt_pii(aadhaar_number, key_version=aes_version, associated_data=aad),
        identifier_blind_index=aadhaar_blind_index(aadhaar_number, key_version=hmac_version),
        key_version=hmac_version,
        captured_by=captured_by,
    )

NAME_TRGM_THRESHOLD = 0.3  # tunable threshold, not specified in the schema docs — revisit if match quality looks off

def mask_mobile(mobile: str | None) -> str | None:
    if not mobile:
        return None
    if len(mobile) <= 4:
        return "*" * len(mobile)
    return "*" * (len(mobile) - 4) + mobile[-4:]


async def search_patients(
    db: AsyncSession,
    *,
    facility_id: uuid.UUID,
    full_name: str | None = None,
    dob=None,
    mobile: str | None = None,
    uhid: str | None = None,
    aadhaar_number: str | None = None,
    abha_number: str | None = None,
    age_years: int | None = None,
    page: int = 1,
    page_size: int = 20,
):
    """Returns (page_of_(patient, score, matched_on, merged_from, matched_fields), total_count).
    Exact-match paths (aadhaar/abha/uhid/mobile) run first; fuzzy name+dob fills in.
    A patient found via multiple paths keeps its highest-scoring match.
    merged_from is the retired UHID/THID when the match came through a merge."""
    matches: dict = {}
    fields: dict = {}

    def _hit(patient, score, key, merged_from=None):
        fields.setdefault(patient.id, [])
        if key not in fields[patient.id]:
            fields[patient.id].append(key)
        existing = matches.get(patient.id)
        if not existing or existing[1] < score:
            matches[patient.id] = (patient, score, key, merged_from)

    # facility_id is required (PR review blocker 4) — cross-facility search
    # is a separate, consent-gated operation, never a default. Unconditional
    # so a future caller can't accidentally reopen the leak by omitting it.
    # status != 'merged' (should-fix, PR review): a merged patient is a
    # tombstone — the target record has already absorbed it. Showing both
    # in results lets a receptionist pick the dead row by mistake.
    base_filter = [
        Patient.deleted_at.is_(None),
        Patient.facility_id == facility_id,
        Patient.status != "merged",
    ]

    if aadhaar_number:
        blind_indexes = list(aadhaar_blind_indexes_all_versions(aadhaar_number).values())
        stmt = (
            select(Patient)
            .join(PatientIdentifier, PatientIdentifier.patient_id == Patient.id)
            .where(
                PatientIdentifier.identifier_type == "aadhaar",
                PatientIdentifier.identifier_blind_index.in_(blind_indexes),
                *base_filter,
            )
        )
        for patient in (await db.execute(stmt)).scalars().all():
            _hit(patient, 1.0, "aadhaar")

    if abha_number:
        stmt = select(Patient).where(Patient.abha_number == abha_number, *base_filter)
        for patient in (await db.execute(stmt)).scalars().all():
            _hit(patient, 1.0, "abha")

    if uhid:
        stmt = select(Patient).where(or_(Patient.uhid == uhid, Patient.thid == uhid), *base_filter)
        for patient in (await db.execute(stmt)).scalars().all():
            _hit(patient, 1.0, "uhid" if patient.uhid == uhid else "thid")

        if not matches:
            merged_stmt = select(Patient).where(
                or_(Patient.uhid == uhid, Patient.thid == uhid),
                Patient.facility_id == facility_id,
                Patient.deleted_at.is_(None),
                Patient.status == "merged",
            )
            for merged_patient in (await db.execute(merged_stmt)).scalars().all():
                if merged_patient.merged_into_patient_id:
                    canonical = await db.get(Patient, merged_patient.merged_into_patient_id)
                    # The surviving record is re-scoped: a merge must never
                    # become a way to reach another facility's patient.
                    if (
                        canonical
                        and canonical.facility_id == facility_id
                        and canonical.deleted_at is None
                        and canonical.status != "merged"
                    ):
                        _hit(canonical, 1.0, "merged_identifier",
                             merged_patient.uhid or merged_patient.thid)

    if mobile:
        stmt = select(Patient).where(Patient.mobile == mobile, *base_filter)
        for patient in (await db.execute(stmt)).scalars().all():
            _hit(patient, 1.0, "mobile")

    if full_name and (dob is not None or age_years is not None):
        # Should-fix (PR review): use the native % (similarity) operator
        # instead of func.similarity() — faster in Postgres since it can use
        # pg_trgm index acceleration. % alone uses pg_trgm's default 0.3,
        # which let "Test Patient Oct" match "Dev Patient" on the shared word
        # (QA 12 Oct 2026); the score must also clear NAME_MATCH_MIN.
        similarity = func.similarity(Patient.full_name, full_name)
        if dob is not None:
            when = [Patient.dob == dob]
            key = "name_dob"
        else:
            this_year = (await facility_today(db, facility_id)).year
            when = [or_(
                Patient.age_years.between(age_years - 2, age_years + 2),
                func.extract("year", Patient.dob).between(
                    this_year - age_years - 2,
                    this_year - age_years + 2,
                ),
            )]
            key = "name_age"
        # Someone asked for "Meena" with the right birth date is Meena Kumari
        # Joshi: a first name alone scores below NAME_MATCH_MIN, so the desk
        # found nobody and registered the patient a second time. Every typed
        # word must begin a word of the stored name, which "Test Patient Oct"
        # against "Dev Patient" doesn't.
        words = [w for w in full_name.split() if len(w) > 1]
        every_word = and_(*(
            Patient.full_name.op("~*")(r"\m" + re.escape(w)) for w in words
        )) if words else false()
        score = case((every_word, func.greatest(similarity, NAME_MATCH_MIN)), else_=similarity)
        stmt = (
            select(Patient, score.label("score"))
            .where(
                or_(
                    and_(Patient.full_name.op("%")(full_name), similarity >= NAME_MATCH_MIN),
                    every_word,
                ),
                *when,
                *base_filter,
            )
            .order_by(score.desc(), Patient.full_name)
            .limit(50)
        )
        for patient, score in (await db.execute(stmt)).all():
            _hit(patient, min(1.0, float(score) + 0.3) if key == "name_dob" else float(score), key)

    # Pagination is intentionally in Python here (should-fix, PR review):
    # search_patients() runs up to 5 independent DB queries (aadhaar, abha,
    # uhid, mobile, name) and deduplicates across them, keeping the best
    # score per patient. This cross-path dedup is inherently a Python
    # operation — SQL can't express "run 5 queries, merge, keep highest score
    # per patient" without a complex CTE. The result set is already small
    # (name path is capped at .limit(50), exact paths return 0-5 rows each),
    # so in-memory sorting and slicing is not a performance concern here.
    # A future single-path-only search (e.g. name-only, no dedup needed)
    # could use DB-side LIMIT/OFFSET directly.
    ranked = sorted(
        ((*m, sorted(fields[m[0].id], key=lambda f: f != m[2])) for m in matches.values()),
        key=lambda m: m[1], reverse=True,
    )
    total = len(ranked)
    start = (page - 1) * page_size
    return ranked[start:start + page_size], total

NAME_MATCH_MIN = 0.5


def _name_key(name: str) -> str:
    return " ".join(name.casefold().split())


async def find_probable_duplicates(
    db: AsyncSession, *, facility_id: uuid.UUID, full_name: str, mobile: str,
    dob=None, age_years: int | None = None,
) -> list[Patient]:
    """Patients at this facility with the same mobile, the same name (case and
    spacing ignored) and the same DOB, or the same age when registered by age.
    Exact on purpose: this blocks a registration until the desk confirms, so
    it must not fire on a family sharing one phone."""
    rows = (await db.execute(select(Patient).where(
        Patient.facility_id == facility_id, Patient.mobile == mobile,
        Patient.deleted_at.is_(None), Patient.status != "merged",
    ))).scalars().all()
    wanted = _name_key(full_name)
    this_year = (await facility_today(db, facility_id)).year
    out = []
    for patient in rows:
        if _name_key(patient.full_name) != wanted:
            continue
        if dob is not None and patient.dob == dob:
            out.append(patient)
        elif dob is None and patient.dob is None and patient.age_years == age_years:
            out.append(patient)
        elif dob is None and patient.dob is not None and age_years is not None \
                and abs((this_year - patient.dob.year) - age_years) <= 1:
            out.append(patient)
    return out


async def find_duplicate_by_aadhaar(
    db: AsyncSession, *, aadhaar_number: str, facility_id: uuid.UUID,
) -> Patient | None:
    """Blocker 8: exact duplicate-check before registration. Checked across
    every active key version (aadhaar_blind_indexes_all_versions), same
    reasoning as search_patients's aadhaar path — a patient registered
    under an old key must still be found before a background re-index job
    catches up. Scoped to facility_id for the same reason search is
    (blocker 4): this is not a cross-facility lookup."""
    blind_indexes = list(aadhaar_blind_indexes_all_versions(aadhaar_number).values())
    stmt = (
        select(Patient)
        .join(PatientIdentifier, PatientIdentifier.patient_id == Patient.id)
        .where(
            PatientIdentifier.identifier_type == "aadhaar",
            PatientIdentifier.identifier_blind_index.in_(blind_indexes),
            Patient.facility_id == facility_id,
            Patient.deleted_at.is_(None),
            Patient.status != "merged",
        )
        .limit(1)
    )
    return (await db.execute(stmt)).scalars().first()


# Columns that PATCH /patients/{id} is allowed to change.
# abha_number / identity_path / identity_status / status / uhid / thid are
# deliberately excluded — those travel through dedicated workflows (ABHA
# verification, merge, UHID generation), not a generic update.
_PATIENT_UPDATEABLE_FIELDS: tuple[str, ...] = PATIENT_UPDATE_FIELDS


def _age_on(dob: date, today: date) -> int:
    return today.year - dob.year - ((today.month, today.day) < (dob.month, dob.day))


async def update_patient(
    db: AsyncSession,
    *,
    patient_id: uuid.UUID,
    facility_id: uuid.UUID,
    payload: PatientUpdate,
    updated_by: uuid.UUID,
    reason: str | None = None,
) -> Patient:
    """W2-03: update a patient record with full audit trail.

    Uses audited_mutation() (app/audit/service.py) rather than the automatic
    listener path for two reasons:
      1. The audit row needs a `reason` field, which the listener has no way
         to capture — it only sees column deltas, not request-level intent.
      2. Patient has not yet been added to listeners.AUDITABLE_MODULE_PREFIXES
         (that rollout is B7's — adding it unilaterally would double-write an
         audit row the moment B7 flips the switch). When that rollout happens,
         this explicit call and the opt-in attributes should be reviewed
         together.

    The audit row and the patient UPDATE share the same transaction via
    get_db() — if either fails, both roll back (see audit/service.py docstring).
    """

    patient = await db.get(Patient, patient_id)
    if patient is None or patient.deleted_at is not None:
        raise ValueError("patient_not_found")
    # Facility scoping — same rule as search (blocker 4): a receptionist at
    # facility A must never be able to update a patient registered at facility B,
    # even with a valid patient_id. Return 404 rather than 403 to avoid leaking
    # that the patient exists at another facility.
    if patient.facility_id != facility_id:
        raise ValueError("patient_not_found")
    if patient.status == "merged":
        raise ValueError("cannot_update_merged_patient")

    # Fields present in the body, including explicit nulls that clear a value.
    new_values = {
        f: getattr(payload, f)
        for f in _PATIENT_UPDATEABLE_FIELDS
        if f in payload.model_fields_set
    }
    # A date of birth is the source of truth for age: store the age it implies
    # on the facility's own date. An age alone means the DOB is unknown, so a
    # stale DOB must not survive next to it and contradict it.
    if new_values.get("dob") is not None:
        today = await facility_today(db, patient.facility_id)
        if new_values["dob"] > today:
            raise ValueError("dob_in_future")
        age = _age_on(new_values["dob"], today)
        if age > 130:
            raise ValueError("age_out_of_range")
        new_values["age_years"] = age
    elif new_values.get("age_years") is not None:
        new_values["dob"] = None
    dob_after = new_values.get("dob", patient.dob)
    age_after = new_values.get("age_years", patient.age_years)
    if dob_after is None and age_after is None:
        raise ValueError("dob_or_age_required")

    # Registration refuses a child without a guardian, so a correction may not
    # take the guardian away again or turn an adult into a child without one.
    # An old chart that never had one can still have its name or mobile fixed.
    guardian_fields = {"guardian_name", "guardian_relationship"}
    guardian = new_values.get("guardian_name", patient.guardian_name)
    relationship = new_values.get("guardian_relationship", patient.guardian_relationship)
    if new_values.keys() & (guardian_fields | {"dob", "age_years"}):
        age_now = (
            _age_on(dob_after, await facility_today(db, patient.facility_id))
            if dob_after is not None else age_after
        )
        if age_now < ADULT_AGE_YEARS and not (guardian or "").strip():
            raise ValueError("guardian_required")
    if new_values.keys() & guardian_fields and guardian and not (relationship or "").strip():
        raise ValueError("guardian_relationship_required")

    # Capture only the fields that actually change, for the old/new diff.
    fields_being_changed = [
        f for f, value in new_values.items() if getattr(patient, f) != value
    ]
    if not fields_being_changed:
        return patient

    async with audited_mutation(
        db,
        facility_id=patient.facility_id,
        action=AuditAction.UPDATE,
        resource_type="patients",
        patient_id=patient.id,
    ) as audit:
        audit.resource_id = patient.id
        audit.old_value = {f: _json_safe_value(getattr(patient, f)) for f in fields_being_changed}
        audit.reason = reason

        for field in fields_being_changed:
            setattr(patient, field, new_values[field])

        patient.updated_by = updated_by
        patient.row_version += 1
        audit.new_value = {f: _json_safe_value(getattr(patient, f)) for f in fields_being_changed}

    await db.flush()
    await db.refresh(patient)
    return patient


def _json_safe_value(v: object) -> object:
    """Coerce date/UUID to strings so old_value/new_value are JSONB-serialisable.
    Mirrors listeners._json_safe() — kept local to avoid importing from audit
    until the Patient model fully opts into the listener rollout."""
    from datetime import date, datetime
    from uuid import UUID
    if isinstance(v, UUID):
        return str(v)
    if isinstance(v, datetime | date):
        return v.isoformat()
    return v


def _patient_snapshot(patient: Patient) -> dict:
    """Minimal before/after snapshot for patient_merge_log — captures only the
    fields the merge action itself can change, not full PHI."""
    return {
        "id": str(patient.id),
        "uhid": patient.uhid,
        "thid": patient.thid,
        "status": patient.status,
        "merged_into_patient_id": str(patient.merged_into_patient_id) if patient.merged_into_patient_id else None,
    }


async def request_merge(
    db: AsyncSession,
    *,
    source_patient_id: uuid.UUID,
    target_patient_id: uuid.UUID,
    caller_facility_id: uuid.UUID | None = None,
    source_type: str,
    reason: str | None,
    requested_by: uuid.UUID,
) -> PatientMergeLog:
    from app.patients.models import PatientMergeLog

    if source_patient_id == target_patient_id:
        raise ValueError("source_patient_id and target_patient_id must differ")

    source = await db.get(Patient, source_patient_id)
    target = await db.get(Patient, target_patient_id)

    # Both records must belong to the caller's facility. Without this an admin
    # could merge two of another hospital's patients, or splice one of theirs
    # into one of ours — and a merge repoints every child row, so it is not an
    # edit anyone can cleanly undo afterwards.
    #
    # The same "not found" message as a genuinely missing id, deliberately: a
    # distinct error would confirm that a patient exists at another facility.
    if caller_facility_id is not None:
        if source is not None and source.facility_id != caller_facility_id:
            source = None
        if target is not None and target.facility_id != caller_facility_id:
            target = None
    if not source or not target:
        raise ValueError("source or target patient not found")

    merge_log = PatientMergeLog(
        source_type=source_type,
        source_patient_id=source_patient_id,
        target_patient_id=target_patient_id,
        requested_by=requested_by,
        status="pending",
        reason=reason,
        before_snapshot={"source": _patient_snapshot(source), "target": _patient_snapshot(target)},
    )
    db.add(merge_log)
    await db.flush()
    await db.refresh(merge_log)
    return merge_log


# Tables that approve_merge actually repoints today. §3 0006 "Merge
# repointing" names the full list (visits, encounters, orders,
# prescriptions, lab_order_items, radiology_order_items, admissions,
# invoices, patient_identifiers, files, vitals, consent_records) — most of
# those tables don't exist yet (0007/0008/... land later). This set is
# checked against live FK metadata by
# test_patient_merge.py::test_repointing_covers_every_patient_fk, which
# fails the build the day a new FK to patients.id appears without a
# matching entry here. Do not add a table name here without also adding
# the repointing code for it below.
REPOINTED_ON_MERGE: frozenset[str] = frozenset(
    {
        "patient_identifiers",
        "visits",
        "appointments",
        "appointment_requests",
        "mch_pregnancies",
        "mch_newborns",
        "clinical_dispositions",
        "orders",
        "prescriptions",
        "procedure_records",
        "ot_schedules",
        "fhir_bundle_transactions",
        "files",
        "admissions",
        "vitals",
        "medication_administration",
        "clinical_incidents",
        "patient_grievances",
        "patient_portal_bindings",
        "emergency_triages",
        "critical_alerts",
        "pharmacy_returns",
        "radiology_attachments",
        "program_enrolments",
        "blood_donors",
        "blood_units",
        "blood_crossmatches",
        "form_submissions",
        "immunization_records",
        "specialty_encounters",
        "scan_share_tickets",
        # ABDM M2/M3. A merged-away chart that keeps its care contexts and
        # links means the surviving patient's ABHA no longer reaches records
        # that are theirs — and the dead chart still offers them to the
        # gateway, which is the worse half.
        "abdm_care_contexts",
        "abdm_care_context_links",
        "abdm_consent_requests",
        # A recent demographic discovery a link-init may still quote; it must
        # name the same chart as the links it starts (0091).
        "abdm_discovery_matches",
        # A released PDF (0096) follows its care context; the file it names
        # moves with "files" above, so the resolver still finds both on one chart.
        "abdm_released_documents",
    }
)

# patient_merge_log itself has FKs to patients.id (source_patient_id,
# target_patient_id) — these must NEVER be repointed. It's the audit trail
# of the merge; rewriting its own references after the fact would let a
# merge erase evidence of which patient was actually merged into which.
AUDIT_TABLES_EXEMPT_FROM_REPOINTING: frozenset[str] = frozenset({"patient_merge_log"})

# Tables owned by other modules whose repointing code has not landed yet.
# When a module dev implements their repointing, they move their table
# from here into REPOINTED_ON_MERGE and add the code below. The test
# enforces this — nothing can silently slip through.
PENDING_REPOINT_OTHER_MODULES: frozenset[str] = frozenset({
    "allergies",      # allergies module — repointing owned by that module's dev
    "invoices",       # B7/0014 — repointing owned by the billing module's dev
})
# visits, orders, prescriptions, procedure_records and ot_schedules moved to
# REPOINTED_ON_MERGE (B3, #284 and procedure contract closure).
#
# Orders and prescriptions were first surfaced when app/orders/models.py became
# importable and the metadata guard could finally see their patient FKs. The
# procedure contract registers procedure_records as well; all three B3-owned
# references are now repointed together by _repoint_order_clinical_records.
#
# Two cross-module entries remain. Invoices require a deliberate exception to
# their post-issue freeze trigger before they can be safely repointed; allergy
# conflict consolidation also needs an explicit clinical rule. Neither is
# silently claimed as complete here.


async def approve_merge(
    db: AsyncSession,
    *,
    merge_log_id: uuid.UUID,
    approved_by: uuid.UUID,
    caller_facility_id: uuid.UUID | None = None,
) -> PatientMergeLog:
    from datetime import datetime

    from app.patients.models import PatientMergeLog

    # Blocker 6: lock the merge log row for the duration of this decision.
    # Without this, two supervisors approving the same request concurrently
    # both read status == "pending" and both proceed.
    merge_log = (
        await db.execute(
            select(PatientMergeLog).where(PatientMergeLog.id == merge_log_id).with_for_update()
        )
    ).scalar_one_or_none()
    if not merge_log:
        raise ValueError("merge request not found")
    if merge_log.status != "pending":
        raise ValueError(f"merge request is not pending (status={merge_log.status})")
    if merge_log.requested_by == approved_by:
        raise ValueError("self_approval_not_allowed")  # maker-checker, matches /user-requests convention

    source = await db.get(Patient, merge_log.source_patient_id)
    target = await db.get(Patient, merge_log.target_patient_id)

    # patient_merge_log carries no facility_id, so the scope comes through the
    # patients. An admin at another facility must not be able to approve this:
    # maker-checker only means anything if both parties belong to the hospital
    # whose records are being merged.
    if caller_facility_id is not None and (
        source is None or source.facility_id != caller_facility_id
        or target is None or target.facility_id != caller_facility_id
    ):
        raise ValueError("merge request not found")

    # Blocker 6: reject merging into a patient that is itself already a
    # merge tombstone. Without this, A->B then B->C leaves A pointing at a
    # dead row; single-hop resolution never reaches C.
    if target.status != "active":
        raise ValueError(
            f"target patient is not active (status={target.status}) — cannot merge into a "
            f"non-active patient; resolve the target's own merge chain first"
        )

    # Blocker 5: refuse to approve until every table with a real FK to
    # patients.id is covered by REPOINTED_ON_MERGE. A half-merge (source
    # tombstoned but child rows still pointing at it) is more dangerous
    # than no merge — /patients/{id}/history would silently return a
    # partial record. request_merge/reject_merge are unaffected and keep
    # shipping; only the destructive step is gated.
    missing = (
        _tables_with_fk_to_patients() - REPOINTED_ON_MERGE - AUDIT_TABLES_EXEMPT_FROM_REPOINTING - PENDING_REPOINT_OTHER_MODULES
    )
    if missing:
        raise NotImplementedError(
            f"merge_repointing_not_implemented: {sorted(missing)} reference patients.id "
            f"but are not yet repointed by approve_merge"
        )

    await _repoint_identifiers(db, source=source, target=target)
    await _repoint_visits(db, source=source, target=target)
    await _repoint_appointments(db, source=source, target=target)
    await _repoint_clinical_dispositions(db, source=source, target=target)
    await _repoint_order_clinical_records(db, source=source, target=target)
    await _repoint_ot_schedules(db, source=source, target=target)
    await _repoint_clinical_incidents(db, source=source, target=target)
    await _repoint_patient_grievances(db, source=source, target=target)
    await _repoint_medication_administration(db, source=source, target=target)
    await _repoint_vitals(db, source=source, target=target)
    await _repoint_admissions(db, source=source, target=target)
    await _repoint_files(db, source=source, target=target)
    await _repoint_fhir_bundle_transactions(db, source=source, target=target)
    await _repoint_abdm_records(db, source=source, target=target)
    await _repoint_emergency_triages(db, source=source, target=target)
    await _repoint_critical_alerts(db, source=source, target=target)
    await _repoint_pharmacy_returns(db, source=source, target=target)
    await _repoint_radiology_attachments(db, source=source, target=target)
    await _repoint_program_enrolments(db, source=source, target=target)
    await _repoint_blood_records(db, source=source, target=target)
    await _repoint_form_submissions(db, source=source, target=target)
    await _repoint_immunization_records(db, source=source, target=target)
    await _repoint_specialty_encounters(db, source=source, target=target)
    await _repoint_scan_share_tickets(db, source=source, target=target)
    await _reconcile_patient_portal_bindings(
        db, source=source, target=target, approved_by=approved_by
    )

    async with audited_mutation(
        db,
        facility_id=source.facility_id,
        action=AuditAction.UHID_MERGE,
        resource_type="patients",
        patient_id=source.id,
    ) as audit:
        audit.resource_id = source.id
        audit.old_value = _patient_snapshot(source)
        source.status = "merged"
        source.merged_into_patient_id = target.id
        source.row_version += 1
        audit.new_value = _patient_snapshot(source)
        audit.reason = merge_log.reason

    await db.flush()

    merge_log.status = "approved"
    merge_log.approved_by = approved_by
    merge_log.approved_at = datetime.now(UTC)
    merge_log.after_snapshot = {"source": _patient_snapshot(source), "target": _patient_snapshot(target)}
    await db.flush()
    await db.refresh(merge_log)
    return merge_log


async def _repoint_identifiers(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's patient_identifiers rows onto target (§3 0006 merge
    repointing rule). UNIQUE (patient_id, identifier_type) means a source
    row can't just be moved if target already has one of that type:

    - target has none of that type yet -> repoint (UPDATE patient_id)
    - target already has one, same blind index -> genuine duplicate
      (confirmed same underlying identifier); drop source's redundant row
    - target already has one, different blind index -> conflicting
      identity evidence. Refused rather than guessed at: silently picking
      one is exactly the kind of mistake this rule exists to prevent.
      Known limitation: blind-index comparison only works cleanly when
      both rows were hashed under the same HMAC key version — a rotation
      between the two registrations could make the same real identifier
      compare as different.
    """
    source_rows = (
        await db.execute(select(PatientIdentifier).where(PatientIdentifier.patient_id == source.id))
    ).scalars().all()
    if not source_rows:
        return

    target_rows = (
        await db.execute(select(PatientIdentifier).where(PatientIdentifier.patient_id == target.id))
    ).scalars().all()
    target_by_type = {row.identifier_type: row for row in target_rows}

    for row in source_rows:
        existing = target_by_type.get(row.identifier_type)
        if existing is None:
            row.patient_id = target.id
        elif existing.identifier_blind_index == row.identifier_blind_index:
            await db.delete(row)
        else:
            raise ValueError(
                f"identifier_conflict: source and target both have a "
                f"{row.identifier_type!r} identifier that do not match — "
                f"cannot auto-repoint, needs manual resolution before this "
                f"merge can be approved"
            )
    await db.flush()


async def _reconcile_patient_portal_bindings(
    db: AsyncSession,
    *,
    source: Patient,
    target: Patient,
    approved_by: uuid.UUID,
) -> None:
    """Preserve portal safety when two patient records become one.

    A lone source binding follows the surviving patient. If both records have
    active portal accounts, the source binding is revoked instead: silently
    granting two accounts access to one clinical identity is not an acceptable
    conflict resolution. Registration can re-verify the revoked account later.
    Historical revoked bindings remain on the original patient as evidence.
    """
    active = (
        await db.execute(
            select(PatientPortalBinding)
            .where(
                PatientPortalBinding.patient_id.in_([source.id, target.id]),
                PatientPortalBinding.revoked_at.is_(None),
            )
            .with_for_update()
        )
    ).scalars().all()
    source_binding = next((row for row in active if row.patient_id == source.id), None)
    if source_binding is None:
        return

    target_has_binding = any(row.patient_id == target.id for row in active)
    old_value = {
        "patient_id": str(source.id),
        "revoked_at": None,
    }
    if target_has_binding:
        now = datetime.now(UTC)
        values = {
            "revoked_at": now,
            "revoked_by": approved_by,
            "revocation_reason": "patient_merge_requires_identity_reverification",
        }
        new_value = {"patient_id": str(source.id), "revoked_at": now.isoformat()}
        reason = "patient_merge_requires_identity_reverification"
    else:
        values = {"patient_id": target.id}
        new_value = {"patient_id": str(target.id), "revoked_at": None}
        reason = "patient_merge_repoint"

    async with audited_mutation(
        db,
        facility_id=source.facility_id,
        action=AuditAction.UPDATE,
        resource_type="patient_portal_bindings",
        user_id=approved_by,
        patient_id=source.id,
    ) as audit:
        audit.resource_id = source_binding.id
        audit.old_value = old_value
        audit.new_value = new_value
        audit.reason = reason
        await db.execute(
            update(PatientPortalBinding)
            .where(
                PatientPortalBinding.patient_id == source.id,
                PatientPortalBinding.user_id == source_binding.user_id,
                PatientPortalBinding.revoked_at.is_(None),
            )
            .values(**values)
        )
    await db.flush()


async def _repoint_patient_grievances(
    db: AsyncSession, *, source: Patient, target: Patient
) -> None:
    """Keep DPDP grievance history attached to the surviving patient record."""
    from app.dpdp.models import PatientGrievance

    await db.execute(
        update(PatientGrievance)
        .where(PatientGrievance.patient_id == source.id)
        .values(patient_id=target.id)
    )
    await db.flush()


async def _repoint_visits(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's visits rows onto target (§3 0006 merge repointing
    rule). Unlike patient_identifiers, visits has no per-patient
    uniqueness constraint to collide with -- a visit is inherently a
    record of one clinical encounter, so every source visit simply
    moves to the target, no conflict case to detect. Without this,
    /patients/{id}/history for the target patient silently omits every
    visit (and everything hanging off it -- encounters, orders,
    diagnoses) that happened before the merge, exactly the "looks like
    it worked and quietly loses clinical history" failure mode this
    module's guard test exists to catch.
    """
    from app.opd.models import Visit

    await db.execute(
        update(Visit).where(Visit.patient_id == source.id).values(patient_id=target.id)
    )
    await db.flush()


async def _repoint_appointments(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Repoints source's appointments and portal appointment requests onto target."""
    from app.appointments.models import Appointment, AppointmentRequest

    await db.execute(
        update(Appointment).where(Appointment.patient_id == source.id).values(patient_id=target.id)
    )
    await db.execute(
        update(AppointmentRequest).where(AppointmentRequest.patient_id == source.id).values(patient_id=target.id)
    )
    # Maternal records follow the mother's chart, and a newborn's link its own (0103).
    from app.mch.models import Newborn, Pregnancy

    await db.execute(update(Pregnancy).where(Pregnancy.patient_id == source.id).values(patient_id=target.id))
    await db.execute(update(Newborn).where(Newborn.patient_id == source.id).values(patient_id=target.id))
    await db.flush()


async def _repoint_clinical_dispositions(
    db: AsyncSession, *, source: Patient, target: Patient
) -> None:
    """Repoints source's clinical_dispositions rows onto target."""
    from app.admissions.models import ClinicalDisposition

    await db.execute(
        update(ClinicalDisposition)
        .where(ClinicalDisposition.patient_id == source.id)
        .values(patient_id=target.id)
    )
    await db.flush()


async def _repoint_order_clinical_records(
    db: AsyncSession, *, source: Patient, target: Patient
) -> None:
    """Move the B3 order-owned patient references as one consistency unit.

    Orders, prescriptions and procedure records each denormalize patient_id.
    Repointing only one would make the surviving encounter point at the target
    while its clinical detail still named the merged-away patient. None of
    these three tables has a per-patient uniqueness constraint, so every row
    can move without conflict resolution.
    """
    from app.orders.models import Order, Prescription
    from app.procedures.models import ProcedureRecord

    await db.execute(
        update(Order).where(Order.patient_id == source.id).values(patient_id=target.id)
    )
    await db.execute(
        update(Prescription)
        .where(Prescription.patient_id == source.id)
        .values(patient_id=target.id)
    )
    await db.execute(
        update(ProcedureRecord)
        .where(ProcedureRecord.patient_id == source.id)
        .values(patient_id=target.id)
    )
    await db.flush()


async def _repoint_fhir_bundle_transactions(
    db: AsyncSession, *, source: Patient, target: Patient
) -> None:
    """Moves source's ABDM transmission records onto target.

    0026 created fhir_bundle_transactions with a patient_id FK and no
    repointing logic; the guard test only saw it once #367 registered the
    ORM model. Repointed rather than exempted: unlike patient_merge_log,
    which must never be rewritten because it is the evidence of the merge,
    this table records what was transmitted *about a person*, and after a
    merge that person is the target.

    0026's index is (patient_id, transmitted_at) and exists to answer "what
    was transmitted about this patient, and when" — the question a DPDP
    access request asks. Rows left on the dead source id make that answer
    incomplete for the surviving patient.

    Raw SQL rather than the ORM model on purpose: FhirBundleTransaction
    arrives with #367, and this module has to keep importing on branches
    without it. The table exists from 0026 either way.

    No uniqueness to collide with — a transmission is a point-in-time fact,
    so every source row simply moves.
    """
    await db.execute(
        text(
            "UPDATE fhir_bundle_transactions SET patient_id = :target_id "
            "WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_files(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's files rows onto target.

    0019 created files with a patient_id FK and no repointing logic; the guard
    test only sees the table once the files router is registered, which #365
    does. Repointed rather than exempted: unlike patient_merge_log, which is
    the evidence of the merge and must never be rewritten, files holds the
    patient's own documents — photos, ID proofs, scanned consent, report PDFs.

    Without this, the surviving patient's document list silently omits
    everything uploaded before the merge, which is the same failure mode
    _repoint_visits exists to prevent.

    Raw SQL rather than importing FileRecord: that import would register the
    model on Base.metadata as a side effect, changing which tables the guard
    sees on branches that don't wire the files router. The table exists from
    0019 regardless.

    No uniqueness to collide with — a file belongs to one patient, so every
    source row simply moves.
    """
    await db.execute(
        text(
            "UPDATE files SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_admissions(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's admissions rows onto target.

    An admission is core clinical history — ward, bed, dates, discharge. Left on the dead source id, the surviving patient's record shows no inpatient stays at all from before the merge.

    Surfaced by test_repointing_covers_every_patient_fk: the FK to patients.id
    was always there, and became visible to the guard when the model was
    registered on Base.metadata.

    Raw SQL rather than importing the model — that import would register it as
    a side effect, changing which tables the guard sees on branches that do not
    otherwise load it. The table exists in the database either way.
    """
    await db.execute(
        text(
            "UPDATE admissions SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_vitals(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's vitals rows onto target.

    Clinical observations follow the patient. A merged-away record keeping its vitals means the surviving chart has a hole exactly where the trend mattered.

    Surfaced by test_repointing_covers_every_patient_fk: the FK to patients.id
    was always there, and became visible to the guard when the model was
    registered on Base.metadata.

    Raw SQL rather than importing the model — that import would register it as
    a side effect, changing which tables the guard sees on branches that do not
    otherwise load it. The table exists in the database either way.
    """
    await db.execute(
        text(
            "UPDATE vitals SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_abdm_records(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's ABDM care contexts, links, consent requests, discovery matches and
    released documents onto target.

    WHY THIS IS NOT THREE PLAIN UPDATES

    abdm_care_contexts carries UNIQUE (patient_id, reference), so if both
    charts hold a context with the same reference the naive UPDATE violates it
    and takes the whole merge down. Same shape of problem as
    _repoint_identifiers, and handled the same way: move what does not
    collide, drop what does.

    Dropping is safe HERE and would not be for an identifier. A care context
    reference is our own generated pointer at a unit of care, not evidence
    about who someone is — two rows with the same reference under one patient
    describe the same care, so the surviving chart loses nothing. If that ever
    stops being true, this becomes a refusal like the identifier case.

    Raw SQL rather than importing the models, for the reason the neighbouring
    repointers give: importing would register them on Base.metadata as a side
    effect and change which tables the merge guard sees.
    """
    await db.execute(
        text(
            """
            DELETE FROM abdm_care_contexts
             WHERE patient_id = :source_id
               AND reference IN (
                   SELECT reference FROM abdm_care_contexts WHERE patient_id = :target_id
               )
            """
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    for table in (
        "abdm_care_contexts",
        "abdm_care_context_links",
        "abdm_consent_requests",
        "abdm_discovery_matches",
        "abdm_released_documents",
    ):
        await db.execute(
            text(f"UPDATE {table} SET patient_id = :target_id WHERE patient_id = :source_id"),
            {"target_id": target.id, "source_id": source.id},
        )
    await db.flush()


async def _repoint_medication_administration(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's medication_administration rows onto target.

    The eMAR is read in adverse-event reviews as a statement of what this patient received. Splitting it across a merged pair makes that record incomplete without saying so.

    Surfaced by test_repointing_covers_every_patient_fk: the FK to patients.id
    was always there, and became visible to the guard when the model was
    registered on Base.metadata.

    Raw SQL rather than importing the model — that import would register it as
    a side effect, changing which tables the guard sees on branches that do not
    otherwise load it. The table exists in the database either way.
    """
    await db.execute(
        text(
            "UPDATE medication_administration SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_emergency_triages(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's emergency_triages rows onto target.

    Emergency triage episodes belong to the patient's continuous clinical record.
    """
    await db.execute(
        text(
            "UPDATE emergency_triages SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_critical_alerts(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's critical_alerts rows onto target."""
    await db.execute(
        text(
            "UPDATE critical_alerts SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_pharmacy_returns(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's pharmacy_returns rows onto target."""
    await db.execute(
        text(
            "UPDATE pharmacy_returns SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_radiology_attachments(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's radiology_attachments rows onto target."""
    await db.execute(
        text(
            "UPDATE radiology_attachments SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_program_enrolments(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's program_enrolments rows onto target."""
    await db.execute(
        text(
            "UPDATE program_enrolments SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_blood_records(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's blood donors, issued blood units, and crossmatches onto target."""
    await db.execute(
        text("UPDATE blood_donors SET patient_id = :target_id WHERE patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.execute(
        text("UPDATE blood_units SET issued_to_patient_id = :target_id WHERE issued_to_patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.execute(
        text("UPDATE blood_crossmatches SET patient_id = :target_id WHERE patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_form_submissions(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's form_submissions rows onto target."""
    await db.execute(
        text("UPDATE form_submissions SET patient_id = :target_id WHERE patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_immunization_records(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's immunization_records rows onto target."""
    await db.execute(
        text("UPDATE immunization_records SET patient_id = :target_id WHERE patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_specialty_encounters(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's specialty_encounters rows onto target."""
    await db.execute(
        text("UPDATE specialty_encounters SET patient_id = :target_id WHERE patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_scan_share_tickets(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's scan_share_tickets rows onto target."""
    await db.execute(
        text("UPDATE scan_share_tickets SET patient_id = :target_id WHERE patient_id = :source_id"),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()



async def _repoint_clinical_incidents(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's clinical_incidents rows onto target.

    Incident history follows the patient — a fall recorded against a duplicate record would vanish from the surviving patient's safety history.

    Surfaced by test_repointing_covers_every_patient_fk: the FK to patients.id
    was always there, and became visible to the guard when the model was
    registered on Base.metadata.

    Raw SQL rather than importing the model — that import would register it as
    a side effect, changing which tables the guard sees on branches that do not
    otherwise load it. The table exists in the database either way.
    """
    await db.execute(
        text(
            "UPDATE clinical_incidents SET patient_id = :target_id WHERE patient_id = :source_id"
        ),
        {"target_id": target.id, "source_id": source.id},
    )
    await db.flush()


async def _repoint_ot_schedules(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's ot_schedules rows onto target (§3 0006 merge
    repointing rule). Same shape as _repoint_visits: ot_schedules.
    patient_id has no per-patient uniqueness constraint, so every
    source row simply moves. Also B3-owned (0017, same as visits) --
    this branch's own migration introduced the FK, so it's this PR's
    job to keep the guard test (test_patient_merge.py) covering it
    rather than leaving a gap it just created.
    """
    from app.ot.models import OtSchedule

    await db.execute(
        update(OtSchedule).where(OtSchedule.patient_id == source.id).values(patient_id=target.id)
    )
    await db.flush()


async def _repoint_fhir_bundle_transactions(db: AsyncSession, *, source: Patient, target: Patient) -> None:
    """Moves source's fhir_bundle_transactions rows onto target (§3 0006
    merge repointing rule). Same shape as _repoint_visits/_repoint_ot_schedules:
    fhir_bundle_transactions.patient_id has no per-patient uniqueness
    constraint, so every source row simply moves. This branch's own migration
    (0038-adjacent FHIR module) introduced the FK, so it's this PR's job to
    keep the guard test (test_patient_merge.py) covering it rather than
    leaving a gap it just created -- same precedent as ot_schedules above.
    Without this, /patients/{id}/history for the target silently omits the
    record that a FHIR bundle was ever built/transmitted for visits that
    happened before the merge.
    """
    from app.integrations.abdm.fhir.models import FhirBundleTransaction

    await db.execute(
        update(FhirBundleTransaction).where(FhirBundleTransaction.patient_id == source.id).values(patient_id=target.id)
    )
    await db.flush()


def _tables_with_fk_to_patients() -> set[str]:
    """Every table currently registered on Base.metadata that has a
    ForeignKey column pointing at patients.id. Shared by approve_merge's
    guard and by the test that keeps it honest."""
    from app.common.db import Base

    tables = set()
    for table in Base.metadata.tables.values():
        if table.name == "patients":
            continue
        for column in table.columns:
            for fk in column.foreign_keys:
                if fk.target_fullname == "patients.id":
                    tables.add(table.name)
    return tables


async def reject_merge(
    db: AsyncSession,
    *,
    merge_log_id: uuid.UUID,
    rejected_by: uuid.UUID,
    reason: str | None,
    caller_facility_id: uuid.UUID | None = None,
) -> PatientMergeLog:
    from app.patients.models import PatientMergeLog

    merge_log = await db.get(PatientMergeLog, merge_log_id)
    if not merge_log:
        raise ValueError("merge request not found")

    # Same scope as approve: rejecting another facility's merge request is a
    # decision on their record, recorded against our user.
    if caller_facility_id is not None:
        source = await db.get(Patient, merge_log.source_patient_id)
        if source is None or source.facility_id != caller_facility_id:
            raise ValueError("merge request not found")
    if merge_log.status != "pending":
        raise ValueError(f"merge request is not pending (status={merge_log.status})")
    if merge_log.requested_by == rejected_by:
        raise ValueError("self_approval_not_allowed")

    # Should-fix: don't overwrite the original request reason, and don't
    # set approved_by on a rejection — a populated approved_by on a
    # rejected request is misleading (implies someone approved it).
    merge_log.status = "rejected"
    merge_log.decision_reason = reason
    await db.flush()
    await db.refresh(merge_log)
    return merge_log
