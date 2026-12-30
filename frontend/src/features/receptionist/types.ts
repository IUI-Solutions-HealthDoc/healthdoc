import { translate } from "@/lib/i18n";
/**
 * Mirrors the patients API. Field names are the wire's — no mapping layer.
 *
 * Contracts read from backend/app/patients/schemas.py rather than guessed; the
 * eMAR and bed-grid rework earlier in this project came from doing it the other
 * way round.
 */

/** POST /patients — `Idempotency-Key` header is mandatory. */
export interface PatientCreate {
  full_name: string;
  sex: "male" | "female" | "other" | "unknown";
  /** Exactly one of dob / age_years is required by the server. */
  dob?: string | null;
  age_years?: number | null;
  mobile?: string | null;
  abha_number?: string | null;
  aadhaar_number?: string | null;
  guardian_name?: string | null;
  guardian_relationship?: string | null;
  address_line?: string | null;
  village_town?: string | null;
  district?: string | null;
  state_code?: string | null;
  pincode?: string | null;
  /** Sent after the desk confirms a possible-duplicate warning names a different person. */
  confirm_not_duplicate?: boolean;
}

export interface Patient {
  id: string;
  uhid: string | null;
  thid: string | null;
  full_name: string;
  sex: string;
  dob: string | null;
  age_years: number | null;
  mobile: string | null;
  abha_number: string | null;
  identity_path: string;
  identity_status: string;
  photo_file_id: string | null;
  facility_id: string;
  created_at: string;
  guardian_name?: string | null;
  guardian_relationship?: string | null;
  address_line?: string | null;
  village_town?: string | null;
  district?: string | null;
  state_code?: string | null;
  pincode?: string | null;
}

/** GET /patients/{id}: the record as stored, with the version a correction must quote. */
export interface PatientRecord extends Patient {
  row_version: number;
  status: string;
}

export interface VisitWithoutToken {
  visit_id: string;
  visit_number: string;
  patient_id: string;
  patient_name: string;
  uhid: string | null;
  thid: string | null;
  department_id: string | null;
  department_name: string | null;
  department_name_hi?: string | null;
  visit_type: string;
  visit_date: string;
  reception_counter?: string | null;
}

/** POST /patients/search — at least one criterion required. */
export interface PatientSearchRequest {
  full_name?: string;
  dob?: string;
  mobile?: string;
  uhid?: string;
  aadhaar_number?: string;
  abha_number?: string;
  /** With full_name instead of dob: matches a stored age or DOB within +-2 years. */
  age_years?: string;
  page?: number;
  page_size?: number;
}

export interface PatientSearchResult {
  id: string;
  uhid: string | null;
  thid?: string | null;
  full_name: string;
  sex: string;
  age_years: number | null;
  dob?: string | null;
  /** The server masks it. Never ask for or display the full number in a list. */
  mobile_masked: string | null;
  match_score: number;
  /** "aadhaar" | "abha" | "uhid" | "thid" | "merged_identifier" | "mobile" | "name_dob" */
  matched_on: string;
  /** Every criterion this patient matched, matched_on first. */
  matched_fields?: string[];
  merged_from_uhid?: string | null;
  photo_file_id?: string | null;
}

export interface PatientSearchResponse {
  items: PatientSearchResult[];
  page: number;
  page_size: number;
  total: number;
}

export interface AbhaOtpRequested {
  session_id: string;
  masked_mobile: string | null;
  /** Fresh OTP requests still available for this desk attempt (server-enforced). */
  resends_remaining?: number;
}

/** Exactly one identifier: the ABHA number (OTP to its linked mobile) or the
 *  Aadhaar number (OTP through Aadhaar). Neither is stored server-side. */
export type AbhaLoginIdentifier =
  | { abha_number: string }
  | { aadhaar: string }
  | { abha_address: string; address_otp?: "mobile" | "aadhaar" }
  | { mobile: string };

/** One ABHA on a mobile number, masked until its OTP is verified. */
export interface AbhaFoundProfile {
  index: number;
  abha_number: string;
  name: string | null;
  gender: string | null;
}

export interface AbhaSearchResult {
  session_id: string;
  profiles: AbhaFoundProfile[];
}

/** A chart at this hospital, to compare with a verified ABHA. */
export interface AbhaChart {
  patient_id: string;
  uhid: string | null;
  thid: string | null;
  full_name: string;
  sex: string | null;
  dob: string | null;
  age_years: number | null;
  mobile_masked: string | null;
  address: string | null;
  abha_number: string | null;
  abha_address: string | null;
}

/** A verified ABHA of someone with no chart yet. The ticket links it once they have one. */
export interface AbhaRegistrationOffer {
  ticket: string;
  abha_number: string | null;
  abha_address: string | null;
  name: string | null;
  sex: "male" | "female" | "other" | null;
  /** Null when the ABHA holds only a year, which is then in year_of_birth. */
  date_of_birth: string | null;
  year_of_birth: number | null;
  /** Ten digits, or as ABDM masks it. */
  mobile: string | null;
  address: string | null;
  district: string | null;
  state: string | null;
  state_code: string | null;
  pincode: string | null;
  photo: string | null;
  /** Charts that already hold this ABHA. */
  linked_charts: AbhaChart[];
  /** Charts without an ABHA whose mobile, name, gender and age all match. */
  returning_charts: AbhaChart[];
}

export interface AbhaIdentityLinked {
  abha_number: string;
  abha_address: string | null;
  name: string | null;
  gender: string | null;
  date_of_birth: string | null;
  /** Null while the person is not registered; `registration` is then set. */
  linked_patient_id: string | null;
  linked: boolean;
  /** Present while enrolment still needs mobile verification or an address. */
  session_id?: string | null;
  next_step?: "complete" | "mobile_verify" | "address_select" | "register" | string;
  suggested_addresses?: string[];
  /** "@sbx" or "@abdm"; NHA counts it in the 18-character limit. */
  address_ending?: string | null;
  /** Server has an NHA profile credential. This is not a local UHID card. */
  has_nha_card?: boolean;
  accounts?: { abha_number: string; name?: string | null }[];
  registration?: AbhaRegistrationOffer | null;
}

/** What ABDM holds for a linked ABHA (CRT_ABHA_113). Shown, never saved: ABDM
 *  masks some of it. `date_of_birth` may be a year alone. */
export interface AbhaProfile {
  abha_number: string;
  abha_address: string | null;
  name: string | null;
  gender: string | null;
  status: string | null;
  kyc_verified: boolean | null;
  date_of_birth: string | null;
  mobile: string | null;
  address: string | null;
  district: string | null;
  state: string | null;
  pincode: string | null;
  /** A data URI, JPEG or PNG only. */
  photo: string | null;
}

/** English is NHA's published text; Hindi is HealthDoc's labelled translation. */
export type ConsentLanguage = "en" | "hi";

export interface AbhaEnrolmentConsent {
  granted: boolean;
  code: string;
  version: string;
  language: ConsentLanguage;
  /** The desk's tick on each of NHA's published statements, by id. */
  statements: Record<string, boolean>;
  /** Digest of the declaration shown; the server refuses ticks on other text. */
  declaration_sha256: string;
}

/** NHA's published ABHA consent as the server rendered it for this patient. */
/** How the ABHA is created; a document flips NHA's first two statements. */
export type ConsentMethod = "aadhaar" | "document";

export interface AbhaDeclaration {
  version: string;
  ownership: "government" | "private";
  language: ConsentLanguage;
  method: ConsentMethod;
  /** Set for a translation: says it is HealthDoc's, not NHA's, wording. */
  notice: string | null;
  intro: string;
  statements: { id: string; text: string; ticked: boolean; required: boolean | null }[];
  sha256: string;
}

/**
 * How confident a match is, in words.
 *
 * `matched_on` matters more than the score: an Aadhaar or UHID hit is an
 * identity match, while a name+DOB hit is a guess that happens to score well.
 * A receptionist choosing between two similar names needs to see which kind
 * they are looking at — this is the difference between attaching a visit to the
 * right chart and merging two people's histories.
 */
export const MATCH_LABELS: Record<string, string> = {
  get aadhaar() { return translate("receptionist.msg.aadhaarMatch"); },
  abha: "ABHA match",
  uhid: "UHID match",
  thid: "THID match",
  get merged_identifier() { return translate("receptionist.msg.mergedUhidMatch"); },
  get mobile() { return translate("receptionist.msg.mobileMatch"); },
  get name_dob() { return translate("receptionist.msg.nameDateOfBirth"); },
  get name_age() { return translate("receptionist.msg.nameAge"); },
};

export function isIdentityMatch(matchedOn: string): boolean {
  return ["aadhaar", "abha", "uhid", "thid", "merged_identifier"].includes(matchedOn);
}

/* ------------------------------------------------------------------ visits */

/**
 * POST /visits. `Idempotency-Key` mandatory.
 *
 * facility_id and created_by are deliberately absent: the server takes both
 * from the token and refuses a body facility_id that disagrees. Sending them
 * would be sending values the server ignores at best and rejects at worst.
 */
/** Mirrors backend VisitType (common/enums.py) and migration 0079's CHECK. */
export type VisitType = "opd" | "ipd" | "day_care" | "emergency" | "teleconsult" | "direct_service";

/** Visit types that take a ward bed — kept beside the union so the two cannot
 *  drift. Mirrors VisitType.bed_occupying() on the backend. */
export const BED_OCCUPYING_VISIT_TYPES: readonly VisitType[] = ["ipd", "day_care"];

/** Visit types that take an OPD counter token — mirrors VisitType.token_issuing().
 *  Everything else creates the visit and stops there; see StartVisit. */
export const TOKEN_ISSUING_VISIT_TYPES: readonly VisitType[] = ["opd"];

export const VISIT_TYPE_LABELS: Record<VisitType, string> = {
  opd: "OPD — outpatient",
  ipd: "IPD — admitted",
  get day_care() { return translate("visitType.day_care"); },
  get emergency() { return translate("role.emergency"); },
  get teleconsult() { return translate("visitType.teleconsult"); },
  get direct_service() { return translate("visitType.direct_service"); },
};

/** The server stamps `visit_date` itself; none is sent. */
export interface VisitCreate {
  patient_id: string;
  visit_type: VisitType;
  department_id?: string | null;
  /** One of the hospital's counters; left out when it uses none. */
  reception_counter?: string;
}

export interface Visit {
  id: string;
  visit_number: string;
  patient_id: string;
  facility_id: string;
  department_id: string | null;
  visit_type: string;
  status: string;
  visit_date: string;
  created_at: string;
  updated_at: string;
}

/* ------------------------------------------------------------------ queues */

/** GET /queue/queues — today's queues at the caller's facility. */
export interface QueueSummary {
  id: string;
  department_id: string;
  doctor_user_id: string;
  doctor_name: string | null;
  room_id: string | null;
  room_number: string | null;
  display_label: string | null;
  service_date: string;
  is_open: boolean;
  waiting_count: number;
  now_serving: string | null;
}

export interface QueueOpeningOption {
  roster_id: string;
  staff_user_id: string;
  staff_name: string;
  department_id: string;
  department_name: string;
  department_name_hi?: string | null;
  room_id: string | null;
  room_number: string | null;
  shift: string;
}

export interface QueueOpeningOptions {
  service_date: string;
  items: QueueOpeningOption[];
}

export interface QueueCreate {
  department_id: string;
  doctor_user_id: string;
  room_id: string | null;
  display_label: string | null;
  service_date: string;
}

export interface QueueCreated extends QueueCreate {
  id: string;
  is_open: boolean;
}

export interface QueueTokenCreate {
  queue_id: string;
  visit_id: string;
  priority?: string;
}

export interface QueueToken {
  id: string;
  queue_id: string;
  visit_id: string | null;
  sequence: number;
  token_display: string;
  status: string;
  priority: string;
  created_at: string;
  called_at: string | null;
  completed_at: string | null;
}

export interface QueueTokenListItem extends QueueToken {
  doctor_name: string;
  room_number: string | null;
  patient_name: string | null;
  patient_identifier: string | null;
  reception_counter?: string | null;
}

export interface TokenPriorityUpdate {
  priority: "senior_citizen" | "pregnant" | "follow_up_recall";
  reason: string;
}

export interface QueueTokenList {
  waiting_count: number;
  now_serving: string | null;
  items: QueueTokenListItem[];
}

/* ------------------------------------------------ HD-12: stale visits */

export interface StaleVisitCandidate {
  visit_id: string;
  visit_number: string;
  patient_id: string;
  patient_name: string;
  patient_uhid: string;
  department_id?: string | null;
  department_name?: string | null;
  department_name_hi?: string | null;
  visit_date: string;
  current_status: string;
  live_token_id?: string | null;
  live_token_display?: string | null;
  live_token_status?: string | null;
  encounter_count: number;
  has_active_encounter: boolean;
  recommended_visit_action: string;
  recommended_token_action?: string | null;
}

export interface StaleVisitsReport {
  total_stale_count: number;
  cutoff_date: string;
  candidates: StaleVisitCandidate[];
}

/** The reviewed visit ids, or an explicit `all`; the server refuses neither. */
export type StaleVisitsReconcileRequest =
  | { visit_ids: string[]; reason: string }
  | { all: true; reason: string };

export interface StaleVisitsReconcileResult {
  reconciled_count: number;
  skipped_count: number;
  reconciled_visits: string[];
  skipped_details: Array<{ visit_id?: string; reason?: string }>;
}


/**
 * M1 CRT_ABHA_405-408: a driving-licence enrolment. The number is provisional
 * until a participating facility verifies the licence; it is never linked to
 * the chart as an ABHA.
 */
export interface DrivingLicenceEnrolmentResult {
  enrolment_number: string;
  enrolment_state: string | null;
  abha_address: string | null;
  is_new: boolean | null;
  linked: false;
}
