"""Canonical enumerated values — single source of truth (docs/schema-conventions.md §7).

Adding a value: PR touching this file + the doc, Tech Lead review. Never inline strings.
Stored as varchar + CHECK constraint; use .sql_check() in __table_args__.
"""
from enum import Enum


class CheckedEnum(str, Enum):
    @classmethod
    def sql_check(cls, column: str) -> str:
        vals = ", ".join(f"'{v.value}'" for v in cls)
        return f"{column} IN ({vals})"

    @classmethod
    def values(cls) -> set[str]:
        """The raw values, for validation and tests.

        Use this instead of hardcoding a list anywhere — a literal list is how the
        doc and the code drift apart, which is what spec_check.py exists to catch.
        """
        return {v.value for v in cls}


class Sex(CheckedEnum):
    MALE = "male"
    FEMALE = "female"
    OTHER = "other"
    UNKNOWN = "unknown"


class IdentityPath(CheckedEnum):  # ADR 0001
    ABDM = "abdm"
    THID = "thid"
    AADHAAR_MOBILE = "aadhaar_mobile"
    DEMOGRAPHICS_ONLY = "demographics_only"


class IdentityStatus(CheckedEnum):
    VERIFIED = "verified"
    IDENTITY_UNVERIFIED = "identity_unverified"
    PHOTO_PENDING = "photo_pending"


class AbhaProfileTokenKind(CheckedEnum):
    """Which ABHA login issued the stored profile X-token (0085).

    The token is only accepted by the endpoint family that issued it: an
    ABHA-number/Aadhaar/mobile login token opens /v3/profile/account, while an
    ABHA-address (PHR) login token opens /v3/phr/web/login/profile. Sending one
    to the other family is refused by ABDM, so the kind travels with the token.
    """
    ABHA = "abha"
    PHR = "phr"


class VisitType(CheckedEnum):
    OPD = "opd"
    IPD = "ipd"
    #: Admitted to a bed and discharged the same day — endoscopy, dialysis,
    #: chemotherapy, minor procedures. Occupies a real bed like an IPD stay, so
    #: ward occupancy counts it; it is separate from IPD because length of stay,
    #: tariff basis and discharge expectations all differ, and folding it into
    #: IPD would make "how many inpatients do we have" unanswerable.
    DAY_CARE = "day_care"
    EMERGENCY = "emergency"
    TELECONSULT = "teleconsult"
    #: Direct walk-in service encounter (e.g. direct lab test or pharmacy purchase)
    #: without requiring a consultation token or doctor note (HD-32).
    DIRECT_SERVICE = "direct_service"

    #: Visit types that take a ward bed. Admission and ward occupancy read this
    #: rather than testing for a literal, so adding a fifth bed-occupying type
    #: is one line here instead of a grep across the codebase.
    @classmethod
    def bed_occupying(cls) -> frozenset[str]:
        return frozenset({cls.IPD.value, cls.DAY_CARE.value})

    #: Visit types that take an OPD counter token. Only a walk-in outpatient
    #: waits in a corridor for a consulting room to call a number. An
    #: admission, a day-care procedure, an emergency and a teleconsult each
    #: reach the clinician another way, and issuing them a token puts a patient
    #: on the waiting-room wall display who is not in that waiting room — and,
    #: for an emergency, makes arrival at the desk depend on somebody having
    #: opened an OPD queue that morning.
    @classmethod
    def token_issuing(cls) -> frozenset[str]:
        return frozenset({cls.OPD.value})


class NursingShift(CheckedEnum):
    """The three shifts a ward handover happens between.

    Named rather than free text because the handover's whole value is being
    able to ask "who held this patient on nights last week" and get an answer.
    """
    MORNING = "morning"
    EVENING = "evening"
    NIGHT = "night"


class VisitStatus(CheckedEnum):
    REGISTERED = "registered"
    IN_QUEUE = "in_queue"
    IN_CONSULTATION = "in_consultation"
    ADMITTED = "admitted"
    DISCHARGED = "discharged"
    CLOSED = "closed"
    LWBS = "lwbs"


class QueueTokenStatus(CheckedEnum):
    WAITING = "waiting"
    CALLED = "called"
    IN_SERVICE = "in_service"
    SKIPPED = "skipped"
    NO_SHOW = "no_show"
    RECALLED = "recalled"
    TRANSFERRED = "transferred"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


class QueuePriority(CheckedEnum):
    """Sort order (high to low): emergency, doctor_recall, admin_override,
    senior_citizen, pregnant, follow_up_recall, normal."""
    EMERGENCY = "emergency"
    DOCTOR_RECALL = "doctor_recall"
    ADMIN_OVERRIDE = "admin_override"
    SENIOR_CITIZEN = "senior_citizen"
    PREGNANT = "pregnant"
    FOLLOW_UP_RECALL = "follow_up_recall"
    NORMAL = "normal"


class OrderStatus(CheckedEnum):
    PLACED = "placed"
    ACCEPTED = "accepted"
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


class ResultStatus(CheckedEnum):
    PENDING = "pending"
    PRELIMINARY = "preliminary"
    FINAL = "final"
    CORRECTED = "corrected"


class RadiologyOrderStatus(CheckedEnum):
    """The radiology ITEM's lifecycle, which is not the order's.

    OrderStatus (placed|accepted|in_progress|completed|cancelled) describes
    what happened to a request. This describes where a study physically is,
    and a modality worklist is built on the difference: 'scanned' means the
    images exist and a radiologist is owed a report; 'reporting' means one is
    being written; 'released' means the referring clinician can act on it.
    Collapsing those into in_progress makes the worklist unable to answer the
    only question it exists to answer.

    0011 originally constrained radiology_order_items.status to OrderStatus,
    which no code path could satisfy — the router has always set scheduled,
    scanned, reporting and released. Corrected in 0020c.
    """
    PLACED = "placed"
    SCHEDULED = "scheduled"
    SCANNED = "scanned"
    REPORTING = "reporting"
    RELEASED = "released"
    CANCELLED = "cancelled"


class PrescriptionItemStatus(CheckedEnum):
    PRESCRIBED = "prescribed"
    PARTIALLY_DISPENSED = "partially_dispensed"
    DISPENSED = "dispensed"
    SUBSTITUTED = "substituted"
    STOPPED = "stopped"
    CANCELLED = "cancelled"


class InvoiceStatus(CheckedEnum):  # ADR 0002
    DRAFT = "draft"
    ISSUED = "issued"
    PARTIALLY_PAID = "partially_paid"
    PAID = "paid"
    WAIVED = "waived"
    CANCELLED = "cancelled"


class ChargeCategory(CheckedEnum):  # ADR 0002
    REGISTRATION = "registration"
    CONSULTATION = "consultation"
    LAB = "lab"
    RADIOLOGY = "radiology"
    PHARMACY = "pharmacy"
    PROCEDURE = "procedure"
    IPD_STAY = "ipd_stay"
    BLOOD = "blood"
    OTHER = "other"


class PaymentStatus(CheckedEnum):  # ADR 0002
    SUCCESS = "success"
    REVERSED = "reversed"


class PaymentMode(CheckedEnum):
    CASH = "cash"
    UPI = "upi"
    CARD = "card"
    NETBANKING = "netbanking"


class AdmissionStatus(CheckedEnum):
    ADMITTED = "admitted"
    TRANSFERRED = "transferred"
    DISCHARGED = "discharged"
    DAMA = "dama"
    DECEASED = "deceased"
    ABSCONDED = "absconded"


class ConsentStatus(CheckedEnum):
    REQUESTED = "requested"
    GRANTED = "granted"
    DENIED = "denied"
    REVOKED = "revoked"
    EXPIRED = "expired"


class SyncSensitivity(CheckedEnum):
    NORMAL = "normal"
    IMPORTANT = "important"
    CRITICAL = "critical"  # never auto-resolved in sync conflicts


class BloodUnitStatus(CheckedEnum):
    AVAILABLE = "available"
    QUARANTINED = "quarantined"
    RESERVED = "reserved"
    ISSUED = "issued"
    DISCARDED = "discarded"
    EXPIRED = "expired"


class BloodComponentType(CheckedEnum):
    WHOLE_BLOOD = "whole_blood"
    PACKED_RBC = "packed_rbc"
    FFP = "ffp"
    PLATELETS = "platelets"
    CRYOPRECIPITATE = "cryoprecipitate"


class BedStatus(CheckedEnum):
    VACANT = "vacant"
    OCCUPIED = "occupied"
    RESERVED = "reserved"
    MAINTENANCE = "maintenance"
    #: Vacated by a discharge or transfer and waiting for housekeeping (0104).
    #: Not admittable; completing the bed turnover task returns it to vacant.
    CLEANING = "cleaning"


class NotificationStatus(CheckedEnum):
    QUEUED = "queued"
    SENT = "sent"
    DELIVERED = "delivered"
    FAILED = "failed"


class PatientStatus(CheckedEnum):
    ACTIVE = "active"
    MERGED = "merged"
    DECEASED = "deceased"


class IdentifierType(CheckedEnum):
    AADHAAR = "aadhaar"
    ABHA = "abha"
    VOTER_ID = "voter_id"
    OTHER = "other"


class MergeStatus(CheckedEnum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    UNMERGED = "unmerged"


class MergeSourceType(CheckedEnum):
    THID = "thid"
    DUPLICATE_UHID = "duplicate_uhid"

class OrderType(CheckedEnum):
    LAB = "lab"
    RADIOLOGY = "radiology"
    PHARMACY = "pharmacy"
    PROCEDURE = "procedure"
    BLOOD = "blood"


class OrderPriority(CheckedEnum):
    ROUTINE = "routine"
    URGENT = "urgent"
    STAT = "stat"


class IcdVersion(CheckedEnum):
    ICD10 = "icd10"
    ICD11 = "icd11"


class DiagnosisType(CheckedEnum):
    PROVISIONAL = "provisional"
    FINAL = "final"
    DIFFERENTIAL = "differential"


class Shift(CheckedEnum):
    MORNING = "morning"
    EVENING = "evening"
    NIGHT = "night"


class Modality(CheckedEnum):
    XRAY = "xray"
    CT = "ct"
    MRI = "mri"
    USG = "usg"
    MAMMO = "mammo"


class DispenseStatus(CheckedEnum):
    RECEIVED = "received"
    IN_PROGRESS = "in_progress"
    PARTIALLY_DISPENSED = "partially_dispensed"
    DISPENSED = "dispensed"
    OUT_OF_STOCK = "out_of_stock"
    SUBSTITUTE_SUGGESTED = "substitute_suggested"
    DOCTOR_APPROVAL_REQUIRED = "doctor_approval_required"
    RETURNED = "returned"
    CANCELLED = "cancelled"


class StockTransactionType(CheckedEnum):
    PURCHASE = "purchase"
    ISSUE = "issue"
    RETURN = "return"
    TRANSFER = "transfer"
    CONSUMPTION = "consumption"
    ADJUSTMENT = "adjustment"
    WRITE_OFF = "write_off"


class GrnStatus(CheckedEnum):
    DRAFT = "draft"
    RECEIVED = "received"
    VERIFIED = "verified"
    CANCELLED = "cancelled"


class IndentStatus(CheckedEnum):
    REQUESTED = "requested"
    APPROVED = "approved"
    REJECTED = "rejected"
    ISSUED = "issued"
    CANCELLED = "cancelled"  # taken back by whoever raised it (0127)


class ApprovalStatus(CheckedEnum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"


class DischargeType(CheckedEnum):
    DISCHARGED = "discharged"
    DAMA = "dama"
    DECEASED = "deceased"
    ABSCONDED = "absconded"
    TRANSFERRED = "transferred"


class BloodGroup(CheckedEnum):
    A_POS = "a_pos"
    A_NEG = "a_neg"
    B_POS = "b_pos"
    B_NEG = "b_neg"
    AB_POS = "ab_pos"
    AB_NEG = "ab_neg"
    O_POS = "o_pos"
    O_NEG = "o_neg"


class ScreeningStatus(CheckedEnum):
    PENDING = "pending"
    PASSED = "passed"
    FAILED = "failed"


class OtStatus(CheckedEnum):
    SCHEDULED = "scheduled"
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


class GrantedByType(CheckedEnum):
    PATIENT = "patient"
    GUARDIAN = "guardian"
    NOMINEE = "nominee"


class ConsentChannel(CheckedEnum):
    VERBAL = "verbal"
    WRITTEN = "written"
    DIGITAL_OTP = "digital_otp"
    ABDM_CONSENT_MANAGER = "abdm_consent_manager"


class AccessChannel(CheckedEnum):
    UI = "ui"
    API = "api"
    ABDM_HIU = "abdm_hiu"
    EXPORT = "export"


class FileAction(CheckedEnum):
    VIEW = "view"
    DOWNLOAD = "download"
    UPLOAD = "upload"
    DELETE_ATTEMPT = "delete_attempt"
    #: A lawful DPDP erasure (#368). Distinct from DELETE_ATTEMPT, which
    #: records a REFUSED deletion — conflating "someone tried and was stopped"
    #: with "the data controller destroyed this on request" would make the
    #: access log useless as evidence in exactly the situation it exists for.
    ERASE = "erase"


class ScanStatus(CheckedEnum):
    """Malware-scan state of an uploaded file (§4A.4).

    `skipped` is deliberately NOT a synonym for `clean`: no scanner was
    configured when the file arrived. scripts/scan_stored_files.py settles
    those rows once one is. Only `infected` stops a download, because
    refusing `skipped` would hide every older report until that has run.

    `failed` (the scanner errored) is separate from `infected` (the
    scanner ran and found something) because the responses differ: one is
    an operational problem, the other is an incident.
    """

    SKIPPED = "skipped"
    PENDING = "pending"
    CLEAN = "clean"
    INFECTED = "infected"
    FAILED = "failed"


# --- v3 compliance wave (DPDP Rules 2025 + NABH DHS 2nd Ed) ---

class GrievanceType(CheckedEnum):
    ACCESS = "access"
    CORRECTION = "correction"
    ERASURE = "erasure"
    CONSENT = "consent"
    BREACH = "breach"
    OTHER = "other"


class GrievanceStatus(CheckedEnum):
    PENDING = "pending"
    UNDER_REVIEW = "under_review"
    RESOLVED = "resolved"
    ESCALATED_DPB = "escalated_dpb"
    CLOSED = "closed"


class BreachStatus(CheckedEnum):
    OPEN = "open"
    CONTAINED = "contained"
    REPORTED = "reported"
    CLOSED = "closed"


class GuardianVerificationMethod(CheckedEnum):
    AADHAAR = "aadhaar"
    DIGILOCKER = "digilocker"
    MANUAL_DOCUMENT = "manual_document"


class MedicationAdministrationStatus(CheckedEnum):
    """eMAR outcome for one scheduled dose (§3 0043, B3/nursing).

    `held` and `refused` are deliberately distinct: held is a clinical decision
    by staff (parameters out of range, procedure pending), refused is the
    patient declining. Both require a reason — an unexplained missed dose is
    the thing an adverse-event review cannot reconstruct.
    """
    GIVEN = "given"
    HELD = "held"
    REFUSED = "refused"
    #: Only as a correction (0126): the dose was never given, for example
    #: recorded for the wrong patient or twice.
    ENTERED_IN_ERROR = "entered_in_error"


class ClinicalIncidentType(CheckedEnum):
    """What kind of clinical incident occurred — §3 0046, NABH DHS.

    Deliberately distinct from data_breach_notifications (0022a), which covers
    DPDP/CERT-In *data* incidents. A patient fall and a leaked record are both
    "incidents" and have nothing else in common: different reporters, different
    review paths, different statutory clocks.
    """
    MEDICATION_ERROR = "medication_error"
    PATIENT_FALL = "patient_fall"
    PRESSURE_INJURY = "pressure_injury"
    WRONG_PATIENT = "wrong_patient"
    WRONG_SITE = "wrong_site"
    EQUIPMENT_FAILURE = "equipment_failure"
    NEEDLESTICK = "needlestick"
    TRANSFUSION_REACTION = "transfusion_reaction"
    HOSPITAL_ACQUIRED_INFECTION = "hospital_acquired_infection"
    NEAR_MISS = "near_miss"
    OTHER = "other"


class ClinicalIncidentSeverity(CheckedEnum):
    """Harm actually reached, not harm risked.

    `near_miss` is a TYPE, not a severity — an event that reached the patient
    with no harm is a different thing from one that never reached them, and
    conflating the two hides the first.
    """
    NO_HARM = "no_harm"
    MINOR = "minor"
    MODERATE = "moderate"
    SEVERE = "severe"
    DEATH = "death"


class ClinicalIncidentStatus(CheckedEnum):
    """Reported -> reviewed -> closed. Never deleted."""
    REPORTED = "reported"
    UNDER_REVIEW = "under_review"
    ACTION_TAKEN = "action_taken"
    CLOSED = "closed"


class IntakeOutputType(CheckedEnum):
    INTAKE_ORAL = "intake_oral"
    INTAKE_IV = "intake_iv"
    OUTPUT_URINE = "output_urine"
    OUTPUT_DRAIN = "output_drain"
    OUTPUT_OTHER = "output_other"


class PurchaseOrderStatus(CheckedEnum):
    DRAFT = "draft"
    APPROVED = "approved"
    SENT = "sent"
    PARTIALLY_RECEIVED = "partially_received"
    RECEIVED = "received"
    CANCELLED = "cancelled"


class StockTransferStatus(CheckedEnum):
    REQUESTED = "requested"
    IN_TRANSIT = "in_transit"
    RECEIVED = "received"
    CANCELLED = "cancelled"


class AdjustmentType(CheckedEnum):
    DAMAGE = "damage"
    EXPIRY = "expiry"
    COUNT_ERROR = "count_error"
    OTHER = "other"


class MaintenanceType(CheckedEnum):
    PREVENTIVE = "preventive"
    BREAKDOWN = "breakdown"
    CALIBRATION = "calibration"
    QA_CHECK = "qa_check"


class TrainingType(CheckedEnum):
    INDUCTION = "induction"
    CLINICAL = "clinical"
    DIGITAL_HEALTH = "digital_health"
    SAFETY = "safety"
    OTHER = "other"


class FhirDirection(CheckedEnum):
    HIP_PUSH = "hip_push"
    HIU_PULL = "hiu_pull"


class DischargeNotificationTarget(CheckedEnum):
    PHARMACY = "pharmacy"
    BILLING = "billing"
    NURSING = "nursing"
    LAB = "lab"
    RADIOLOGY = "radiology"
    PATIENT = "patient"


class ModuleCode(CheckedEnum):
    """The ONLY per-facility toggleable modules (facility_modules).

    Exactly five. Everything else — patients, registration, opd/encounters, queue,
    departments, billing, consent, audit, files, users, notifications, inventory,
    ipd, emergency, patient_portal, abdm, refunds — is CORE and can never be
    disabled (see common/modules.CORE_MODULES).

    Inventory is deliberately core *because* pharmacy is optional: consumables,
    reagents and ward stock exist even with no dispensary.
    """
    PHARMACY = "pharmacy"
    LAB = "lab"                 # pathology
    RADIOLOGY = "radiology"
    OT = "ot"
    BLOOD_BANK = "blood_bank"


class ProcedureSetting(CheckedEnum):
    """Where a procedure happened — decoupled from the OT module so minor
    procedures are recordable and billable at a facility with no theatre."""
    OPD_MINOR = "opd_minor"
    BEDSIDE = "bedside"
    EMERGENCY = "emergency"
    OT = "ot"


class FulfilmentMode(CheckedEnum):
    INTERNAL = "internal"
    EXTERNAL_REFERRAL = "external_referral"

class AllergenType(CheckedEnum):
    DRUG = "drug"
    FOOD = "food"
    ENVIRONMENTAL = "environmental"
    OTHER = "other"


class AllergySeverity(CheckedEnum):
    """Reaction severity as observed. `anaphylaxis` is deliberately separate from
    `severe` — it drives a hard block at prescribing, not a warning."""
    MILD = "mild"
    MODERATE = "moderate"
    SEVERE = "severe"
    ANAPHYLAXIS = "anaphylaxis"


class AllergyStatus(CheckedEnum):
    """Allergy records are corrected, never deleted — a removed allergy that was
    real is the failure mode this enum exists to prevent. `refuted` = clinically
    ruled out; `entered_in_error` = wrong patient/typo."""
    ACTIVE = "active"
    INACTIVE = "inactive"
    REFUTED = "refuted"
    ENTERED_IN_ERROR = "entered_in_error"
