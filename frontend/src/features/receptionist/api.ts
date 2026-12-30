import { api, downloadBlob } from "@/lib/api";

import type {
  Patient,
  PatientCreate,
  PatientRecord,
  PatientSearchRequest,
  PatientSearchResponse,
  AbhaDeclaration,
  ConsentLanguage,
  ConsentMethod,
  DrivingLicenceEnrolmentResult,
  AbhaEnrolmentConsent,
  AbhaIdentityLinked,
  AbhaProfile,
  AbhaLoginIdentifier,
  AbhaOtpRequested,
  AbhaSearchResult,
  QueueSummary,
  QueueCreate,
  QueueCreated,
  QueueOpeningOptions,
  QueueToken,
  QueueTokenCreate,
  QueueTokenList,
  TokenPriorityUpdate,
  Visit,
  VisitCreate,
  VisitWithoutToken,
  StaleVisitsReport,
  StaleVisitsReconcileRequest,
  StaleVisitsReconcileResult,
} from "./types";
import {
  digitsOnly,
  normaliseIndianMobileInput,
  normaliseUhidInput,
} from "./patientValidation";
import { translate } from "@/lib/i18n";

/**
 * Register a patient.
 *
 * `idempotencyKey` is generated once when the form opens, not per submit, and
 * that is the whole point: a receptionist who double-clicks, or whose network
 * drops after the server committed, must not create a second chart for the same
 * person. The server reserves the key before doing any work and replays the
 * stored response, so a retry returns the original patient with the original
 * UHID rather than allocating a new one.
 */
export function registerPatient(
  payload: PatientCreate,
  idempotencyKey: string,
): Promise<Patient> {
  return api<Patient>("/patients", {
    method: "POST",
    body: JSON.stringify(payload),
    idempotencyKey,
  });
}

function loginIdentifierBody(identifier: AbhaLoginIdentifier): Record<string, string> {
  if ("aadhaar" in identifier) return { aadhaar: digitsOnly(identifier.aadhaar) };
  if ("mobile" in identifier) return { mobile: digitsOnly(identifier.mobile) };
  if ("abha_address" in identifier) {
    // VRFY_ABHA_102: an ABHA address may be proved with an Aadhaar OTP instead.
    return identifier.address_otp === "aadhaar"
      ? { abha_address: identifier.abha_address.trim(), address_otp: "aadhaar" }
      : { abha_address: identifier.abha_address.trim() };
  }
  return { abha_number: digitsOnly(identifier.abha_number) };
}

/** M1 VRFY_ABHA_301: a self-hosted image challenge for the mobile lookup. */
export interface AbhaCaptcha { captcha_id: string; image: string }

export function getAbhaCaptcha(): Promise<AbhaCaptcha> {
  return api<AbhaCaptcha>("/abdm/abha/captcha");
}

/** The masked ABHA profiles on a mobile number. No OTP is sent (VRFY_ABHA_302).
 *  Here and below, a null patient is someone not registered yet. */
export function searchAbhaByMobile(
  patientId: string | null,
  mobile: string,
  captcha: { captcha_id: string; captcha_answer: string },
  idempotencyKey: string,
): Promise<AbhaSearchResult> {
  return api<AbhaSearchResult>("/abdm/abha/search", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, mobile, ...captcha }),
    idempotencyKey,
  });
}

/** The OTP for the chosen profile. Asking again is a resend, whichever profile it is for. */
export function requestAbhaProfileOtp(sessionId: string, index: number, idempotencyKey: string): Promise<AbhaOtpRequested> {
  return api<AbhaOtpRequested>("/abdm/abha/search/request-otp", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, index }),
    idempotencyKey,
  });
}

/** Link an ABHA verified before registration to the patient's chart (VRFY_ABHA_306). */
export function linkRegisteredAbha(ticket: string, patientId: string, idempotencyKey: string): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/registration/link", {
    method: "POST",
    body: JSON.stringify({ ticket, patient_id: patientId }),
    idempotencyKey,
  });
}

export function requestAbhaLoginOtp(
  patientId: string | null,
  identifier: AbhaLoginIdentifier,
  idempotencyKey: string,
): Promise<AbhaOtpRequested> {
  return api<AbhaOtpRequested>("/abdm/abha/login/request-otp", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, ...loginIdentifierBody(identifier) }),
    idempotencyKey,
  });
}

/** Fresh OTP for the same desk attempt. The server enforces the cooldown and
 *  resend limit and consumes the previous session only once ABDM accepted. */
export function resendAbhaOtp(
  flow: "existing" | "new",
  patientId: string | null,
  sessionId: string,
  identifier: AbhaLoginIdentifier,
  idempotencyKey: string,
): Promise<AbhaOtpRequested> {
  const path = flow === "existing" ? "/abdm/abha/login/resend-otp" : "/abdm/abha/enrol/aadhaar/resend-otp";
  return api<AbhaOtpRequested>(path, {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId, ...loginIdentifierBody(identifier) }),
    idempotencyKey,
  });
}

export function selectAbhaLoginAccount(
  patientId: string | null,
  sessionId: string,
  abhaNumber: string,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/login/select-account", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId, abha_number: digitsOnly(abhaNumber) }),
    idempotencyKey,
  });
}

export function verifyAbhaLoginOtp(
  sessionId: string,
  otp: string,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/login/verify-otp", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, otp }),
    idempotencyKey,
  });
}

export async function getAbhaEnrolmentDeclaration(
  patientId: string,
  language: ConsentLanguage = "en",
  method: ConsentMethod = "aadhaar",
): Promise<AbhaDeclaration> {
  const result = await api<{ declaration: AbhaDeclaration }>(
    `/abdm/abha/enrol/consent?patient_id=${encodeURIComponent(patientId)}&language=${language}&method=${method}`,
  );
  return result.declaration;
}

export function requestAbhaEnrolmentOtp(
  patientId: string,
  aadhaar: string,
  consent: AbhaEnrolmentConsent,
  idempotencyKey: string,
): Promise<AbhaOtpRequested> {
  return api<AbhaOtpRequested>("/abdm/abha/enrol/aadhaar/request-otp", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, aadhaar: digitsOnly(aadhaar), consent }),
    idempotencyKey,
  });
}

export function verifyAbhaEnrolmentOtp(
  sessionId: string,
  otp: string,
  mobile: string | null,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  // Patient storage uses E.164; the ABHA verify endpoint requires ten national
  // digits. Normalize only this boundary, not registration/search storage.
  const normalisedMobile = mobile ? normaliseIndianMobileInput(mobile) : null;
  if (mobile && !normalisedMobile) {
    throw new Error(translate("receptionist.ui.enterAValidIndianMobileNumber"));
  }
  return api<AbhaIdentityLinked>("/abdm/abha/enrol/aadhaar/verify-otp", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, otp, mobile: normalisedMobile?.slice(3) ?? null }),
    idempotencyKey,
  });
}

export function requestEnrolmentMobileOtp(
  patientId: string,
  sessionId: string,
  mobile: string,
  idempotencyKey: string,
): Promise<AbhaOtpRequested> {
  const normalised = normaliseIndianMobileInput(mobile);
  if (!normalised) throw new Error(translate("receptionist.ui.enterAValidIndianMobileNumber"));
  return api<AbhaOtpRequested>("/abdm/abha/enrol/mobile/request-otp", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId, mobile: normalised.slice(3) }),
    idempotencyKey,
  });
}

export function verifyEnrolmentMobileOtp(
  sessionId: string,
  otp: string,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/enrol/mobile/verify-otp", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, otp }),
    idempotencyKey,
  });
}

export interface LgdOption { code: string; name: string }

export async function listLgdStates(): Promise<LgdOption[]> {
  return (await api<{ states: LgdOption[] }>("/abdm/abha/lgd/states")).states;
}

export async function listLgdDistricts(stateCode: string): Promise<LgdOption[]> {
  const path = `/abdm/abha/lgd/districts?state_code=${encodeURIComponent(stateCode)}`;
  return (await api<{ districts: LgdOption[] }>(path)).districts;
}

/** M1 CRT_ABHA_301-309: details exactly as on the Aadhaar card. */
export interface DemographicEnrolment {
  patient_id: string;
  aadhaar: string;
  name: string;
  date_of_birth: string;
  gender: "M" | "F" | "O";
  mobile: string;
  address: string;
  pincode: string;
  state_code: string;
  district_code: string;
  consent: AbhaEnrolmentConsent;
}

export function enrolAbhaByDemographics(
  body: DemographicEnrolment,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/enrol/demographic", {
    method: "POST",
    body: JSON.stringify({ ...body, aadhaar: digitsOnly(body.aadhaar) }),
    idempotencyKey,
  });
}

export function requestLicenceEnrolmentOtp(
  patientId: string,
  mobile: string,
  consent: AbhaEnrolmentConsent,
  idempotencyKey: string,
): Promise<AbhaOtpRequested> {
  return api<AbhaOtpRequested>("/abdm/abha/enrol/driving-licence/request-otp", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, mobile, consent }),
    idempotencyKey,
  });
}

export function resendLicenceEnrolmentOtp(
  patientId: string,
  sessionId: string,
  mobile: string,
  idempotencyKey: string,
): Promise<AbhaOtpRequested> {
  return api<AbhaOtpRequested>("/abdm/abha/enrol/driving-licence/resend-otp", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId, mobile }),
    idempotencyKey,
  });
}

export function verifyLicenceEnrolmentOtp(
  patientId: string,
  sessionId: string,
  otp: string,
  idempotencyKey: string,
): Promise<void> {
  return api<void>("/abdm/abha/enrol/driving-licence/verify-otp", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId, otp }),
    idempotencyKey,
  });
}

/** M1 CRT_ABHA_405/406: the licence as printed and both sides photographed. */
export interface DrivingLicenceEnrolment {
  session_id: string;
  patient_id: string;
  licence_number: string;
  first_name: string;
  middle_name: string;
  last_name: string;
  date_of_birth: string;
  gender: "M" | "F" | "O";
  address: string;
  pincode: string;
  state_code: string;
  district_code: string;
  front_photo: string;
  back_photo: string;
  /** CRT_ABHA_407: the operator checked the licence against the person. */
  operator_verified: true;
}

export function enrolByDrivingLicence(
  body: DrivingLicenceEnrolment,
  idempotencyKey: string,
): Promise<DrivingLicenceEnrolmentResult> {
  return api<DrivingLicenceEnrolmentResult>("/abdm/abha/enrol/driving-licence", {
    method: "POST",
    body: JSON.stringify(body),
    idempotencyKey,
  });
}

export function downloadNhaAbhaCard(patientId: string): Promise<Blob> {
  return downloadBlob(`/abdm/abha/patients/${patientId}/abha-card`);
}

export function submitEnrolmentAbhaAddress(
  patientId: string,
  sessionId: string,
  abhaAddress: string,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/enrol/abha-address", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId, abha_address: abhaAddress }),
    idempotencyKey,
  });
}

/** CRT_ABHA_112 (a): finish with the address ABDM already gave this ABHA. */
export function keepEnrolmentAbhaAddress(
  patientId: string,
  sessionId: string,
  idempotencyKey: string,
): Promise<AbhaIdentityLinked> {
  return api<AbhaIdentityLinked>("/abdm/abha/enrol/abha-address/keep", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId, session_id: sessionId }),
    idempotencyKey,
  });
}

export function getAbhaProfile(patientId: string): Promise<AbhaProfile> {
  return api<AbhaProfile>(`/abdm/abha/patients/${patientId}/abha-profile`);
}

/**
 * Normalise a criterion before it is matched.
 *
 * From PR #412 (Kunal). A receptionist reading a UHID off a card types it as
 * printed — "in-rj-jpr001 2026 000041 3" — and an exact-match column never
 * sees it. Mobile and ABHA are the same: spaces, +91 and hyphens are how people
 * write numbers, not how they are stored.
 *
 * full_name is deliberately NOT normalised beyond trimming: it is matched
 * fuzzily server-side, and stripping punctuation would damage names that
 * legitimately contain it.
 */
function normaliseCriteria(criteria: PatientSearchRequest): PatientSearchRequest {
  const out: PatientSearchRequest = { ...criteria };

  if (out.uhid) out.uhid = normaliseUhidInput(out.uhid);
  if (out.mobile) out.mobile = normaliseIndianMobileInput(out.mobile) ?? out.mobile.trim();
  if (out.abha_number) out.abha_number = digitsOnly(out.abha_number);
  if (out.full_name) out.full_name = out.full_name.trim();

  return out;
}

/** At least one criterion is required — the server rejects an empty search. */
export function searchPatients(
  criteria: PatientSearchRequest,
  page = 1,
  pageSize = 20,
): Promise<PatientSearchResponse> {
  return api<PatientSearchResponse>("/patients/search", {
    method: "POST",
    // A search is a POST because the criteria include Aadhaar and ABHA numbers,
    // which must not end up in a query string, a browser history entry or an
    // access log.
    //
    // Aadhaar is never sent FROM this UI at all — PatientSearchRequest carries
    // the field because the endpoint accepts it, but the receptionist screen
    // offers no input for it. Also PR #412's call.
    body: JSON.stringify({
      page,
      page_size: pageSize,
      ...(({ age_years, ...rest }) => ({
        ...rest,
        ...(age_years ? { age_years: Number(age_years) } : {}),
      }))(normaliseCriteria(criteria)),
    }),
    idempotencyKey: null, // creates nothing
  });
}

/**
 * Open a visit.
 *
 * The registration invoice is raised inside the same server transaction (#389),
 * so this one call is what puts the patient into the billing chain. A retry
 * replays rather than opening a second visit — which would mean a second
 * registration fee.
 */
export function createVisit(
  payload: VisitCreate,
  idempotencyKey: string,
): Promise<Visit> {
  return api<Visit>("/visits", {
    method: "POST",
    body: JSON.stringify(payload),
    idempotencyKey,
  });
}

export function getVisit(visitId: string): Promise<Visit> {
  return api<Visit>(`/visits/${visitId}`);
}

/** Today's queues at the caller's facility, shortest first. */
export function listQueues(): Promise<QueueSummary[]> {
  return api<QueueSummary[]>("/queue/queues");
}

/** Available named roster rows reception can use to open today's queue. */
export function listQueueOpeningOptions(): Promise<QueueOpeningOptions> {
  return api<QueueOpeningOptions>("/queue/opening-options");
}

/** Open one clinic queue from a roster option. */
export function createQueue(
  payload: QueueCreate,
  idempotencyKey: string,
): Promise<QueueCreated> {
  return api<QueueCreated>("/queue/queues", {
    method: "POST",
    body: JSON.stringify(payload),
    idempotencyKey,
  });
}

/** Tokens for one queue, with the current now_serving. */
export function listQueueTokens(queueId: string): Promise<QueueTokenList> {
  return api<QueueTokenList>(`/queue/queues/${queueId}/tokens`);
}

/** Raise a waiting token to a receptionist-authorised priority tier. */
export function updateTokenPriority(
  tokenId: string,
  payload: TokenPriorityUpdate,
  idempotencyKey: string,
): Promise<QueueToken> {
  return api<QueueToken>(`/queue/tokens/${tokenId}/priority`, {
    method: "PATCH",
    body: JSON.stringify(payload),
    idempotencyKey,
  });
}

/** Issue a token against a visit. Retry-safe for the same reason as the visit. */
export function issueToken(
  payload: QueueTokenCreate,
  idempotencyKey: string,
): Promise<QueueToken> {
  return api<QueueToken>("/queue/tokens", {
    method: "POST",
    body: JSON.stringify({ priority: "normal", ...payload }),
    idempotencyKey,
  });
}

/** Visits requiring queue tokens that have not yet been assigned. */
export function listVisitsWithoutTokens(limit = 50): Promise<VisitWithoutToken[]> {
  return api<VisitWithoutToken[]>(`/queue/visits-without-tokens?limit=${limit}`);
}

/** Upload a patient identification photograph. */
export async function uploadPatientPhoto(
  patientId: string,
  file: File,
  idempotencyKey: string,
): Promise<{ photo_file_id: string; status: string }> {
  const formData = new FormData();
  formData.append("upload", file);
  return api<{ photo_file_id: string; status: string }>(`/patients/${patientId}/photo`, {
    method: "POST",
    idempotencyKey,
    body: formData,
  });
}

/** The patient photo itself. Read through the application because the page's
 * content policy does not load images from the file store's own address. */
export function getPatientPhoto(patientId: string): Promise<Blob> {
  return downloadBlob(`/patients/${patientId}/photo/content`);
}

/** Remove patient photograph. */
export function deletePatientPhoto(
  patientId: string,
  idempotencyKey: string,
): Promise<{ status: string }> {
  return api<{ status: string }>(`/patients/${patientId}/photo`, {
    method: "DELETE",
    idempotencyKey,
  });
}

/** The full record, for correcting it. */
export function getPatientRecord(patientId: string): Promise<PatientRecord> {
  return api<PatientRecord>(`/patients/${patientId}`);
}

/**
 * Correct demographics on an existing patient record. `rowVersion` is the
 * version the desk read: if the record has changed since, the server refuses
 * with `stale_write` and the current record instead of overwriting it.
 */
export function updatePatientDemographics(
  patientId: string,
  payload: Partial<PatientCreate> & { reason?: string },
  rowVersion: number,
  idempotencyKey: string,
): Promise<PatientRecord> {
  return api<PatientRecord>(`/patients/${patientId}`, {
    method: "PATCH",
    idempotencyKey,
    ifMatch: rowVersion,
    body: JSON.stringify(payload),
  });
}

/** HD-12: Retrieve stale visits report. */
export function getStaleVisits(): Promise<StaleVisitsReport> {
  return api<StaleVisitsReport>("/queue/stale-visits");
}

/** HD-12: Reconcile stale visits (e.g. mark LWBS/closed). */
export function reconcileStaleVisits(
  request: StaleVisitsReconcileRequest,
  idempotencyKey: string,
): Promise<StaleVisitsReconcileResult> {
  return api<StaleVisitsReconcileResult>("/queue/reconcile-stale-visits", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(request),
  });
}

/** HD-36: matches the reception-ticket API, not the original PHR callback DTO. */
export interface ScanShareTicketItem {
  id: string;
  token_number: string;
  abha_address: string;
  status: "active" | "checked_in" | "expired";
  counter: string | null;
  patient_id: string | null;
  patient_uhid: string | null;
  /** Set while an emergency patient's identity is unconfirmed. */
  patient_thid: string | null;
  patient_name: string | null;
  mobile: string | null;
  abha_number: string | null;
  profile_data: Record<string, unknown>;
  expires_at: string;
  created_at: string;
  checked_in_at: string | null;
}

export interface ScanShareCheckInResponse {
  ticket_id: string;
  token_number: string;
  counter: string;
  patient_id: string | null;
  patient_uhid: string | null;
  patient_name: string | null;
  abha_address: string;
  check_in_time: string | null;
  slip_barcode_data: string;
}

export async function listScanShareTickets(
  status = "active",
  limit = 100,
): Promise<ScanShareTicketItem[]> {
  const tickets = await api<ScanShareTicketItem[]>(
    `/abdm/scan-share/tickets?status=${encodeURIComponent(status)}&limit=${limit}`,
  );
  if (!Array.isArray(tickets)) throw new Error(translate("receptionist.msg.unexpectedReceptionTicketResponse"));
  return tickets;
}

/** Prefer the immutable ticket UUID; short human tokens can be ambiguous. */
export function getScanShareTicket(reference: string): Promise<ScanShareTicketItem> {
  return api<ScanShareTicketItem>(`/abdm/scan-share/tickets/${encodeURIComponent(reference)}`);
}

export function checkInScanShareTicket(
  ticketId: string,
  /** Null in a hospital that uses no counters. */
  counter: string | null,
  idempotencyKey: string,
): Promise<ScanShareCheckInResponse> {
  return api<ScanShareCheckInResponse>(
    `/abdm/scan-share/tickets/${encodeURIComponent(ticketId)}/check-in`,
    {
      method: "POST",
      // Server locks the ticket; identical retries preserve the original check-in.
      idempotencyKey,
      body: JSON.stringify({ counter }),
    },
  );
}


