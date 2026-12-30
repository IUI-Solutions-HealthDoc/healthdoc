import { api, newIdempotencyKey } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";

export interface EmergencyPatientInput {
  full_name?: string;
  sex: "male" | "female" | "other" | "unknown";
  age_years: number;
  mobile?: string;
}

export interface EmergencyPatient {
  id: string;
  thid: string | null;
  uhid: string | null;
  full_name: string;
  sex: string;
  age_years: number | null;
  identity_path: string;
  identity_status: string;
  facility_id: string;
}

/** Mirrors backend PromotionOut / patient_merge_log for THID→UHID. */
export interface PromotionLog {
  id: string;
  source_type: string;
  source_patient_id: string;
  target_patient_id: string;
  requested_by: string;
  requested_at: string;
  approved_by: string | null;
  approved_at: string | null;
  status: string;
  reason: string | null;
  unmerge_reason: string | null;
}

/**
 * The caller owns the key: resending the same unchanged form must reuse it, or
 * a lost response becomes a second THID for one unidentified arrival.
 */
export function registerEmergencyPatient(
  payload: EmergencyPatientInput,
  idempotencyKey: string,
): Promise<EmergencyPatient> {
  return api<EmergencyPatient>("/emergency/patients", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

/** One chart on the supervisor's identity page. Mirrors backend IdentityCase. */
export interface IdentityCase {
  patient_id: string;
  thid: string | null;
  uhid: string | null;
  full_name: string;
  sex: string | null;
  age_years: number | null;
  registered_at: string;
  promotion: {
    id: string;
    status: string;
    reason: string | null;
    requested_by_name: string | null;
    requested_at: string;
    approved_by_name: string | null;
    approved_at: string | null;
    can_approve: boolean;
    can_unmerge: boolean;
  } | null;
}

export interface IdentityCases {
  to_request: IdentityCase[];
  pending: IdentityCase[];
  approved: IdentityCase[];
}

export function listIdentityCases(): Promise<IdentityCases> {
  return api<IdentityCases>("/emergency/patients/identity-cases");
}

/** Supervisor A: open a pending THID→UHID promotion (maker). */
export function requestThidPromotion(
  patientId: string,
  reason?: string,
): Promise<PromotionLog> {
  return api<PromotionLog>(`/emergency/patients/${patientId}/promote`, {
    method: "POST",
    body: JSON.stringify({ reason: reason?.trim() || null }),
    idempotencyKey: newIdempotencyKey(),
  });
}

/** Supervisor B: approve — different person from requester (checker). */
export function approveThidPromotion(mergeLogId: string): Promise<PromotionLog> {
  return api<PromotionLog>(`/emergency/patients/promotions/${mergeLogId}/approve`, {
    method: "POST",
    body: JSON.stringify({}),
    idempotencyKey: newIdempotencyKey(),
  });
}

/** Supervisor C: reverse an approved promotion — different from approver. */
export function unmergeThidPromotion(
  mergeLogId: string,
  reason?: string,
): Promise<PromotionLog> {
  return api<PromotionLog>(`/emergency/patients/promotions/${mergeLogId}/unmerge`, {
    method: "POST",
    body: JSON.stringify({ reason: reason?.trim() || null }),
    idempotencyKey: newIdempotencyKey(),
  });
}

export interface EmergencyWorklistItem {
  visit_id: string;
  visit_number: string;
  patient_id: string;
  thid?: string | null;
  uhid?: string | null;
  full_name: string;
  age_years?: number | null;
  sex: string;
  arrival_time: string;
  status: string;
  visit_type: string;
  /** Open longer than 24 h: shown apart for review, never auto-closed. */
  stale?: boolean;
  /** From triage; null until a nurse has triaged the patient. */
  acuity_level?: EmergencyAcuity | null;
  chief_complaint?: string | null;
  /** When a doctor opened the consultation, also for a patient nobody triaged. */
  seen_at?: string | null;
  /** The doctor ordered admission; the patient is waiting for a bed. */
  admission_ordered?: boolean;
}

export const ACUITY_BADGE_KEYS = {
  resuscitation: "emergency.acuityBadgeP1",
  emergent: "emergency.acuityBadgeP2",
  urgent: "emergency.acuityBadgeP3",
  non_urgent: "emergency.acuityBadgeP4",
} as const satisfies Record<EmergencyAcuity, MessageKey>;

const ACUITY_ORDER: EmergencyAcuity[] = ["resuscitation", "emergent", "urgent", "non_urgent"];

/** Most urgent first; not triaged yet comes before "urgent", since nobody has looked. */
export function byUrgency(a: EmergencyWorklistItem, b: EmergencyWorklistItem): number {
  const rank = (item: EmergencyWorklistItem) => (item.acuity_level ? ACUITY_ORDER.indexOf(item.acuity_level) : 1.5);
  return rank(a) - rank(b) || a.arrival_time.localeCompare(b.arrival_time);
}

export function listEmergencyWorklist(): Promise<EmergencyWorklistItem[]> {
  return api<EmergencyWorklistItem[]>("/emergency/worklist");
}

export interface EmergencyVisitResult {
  id: string;
  visit_number: string;
  patient_id: string;
  visit_type: string;
  status: string;
}

export function createEmergencyVisit(patientId: string): Promise<EmergencyVisitResult> {
  return api<EmergencyVisitResult>("/visits", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    idempotencyKey: newIdempotencyKey(),
    body: JSON.stringify({
      patient_id: patientId,
      visit_type: "emergency",
      visit_date: new Date().toISOString(),
    }),
  });
}

export type EmergencyAcuity = "resuscitation" | "emergent" | "urgent" | "non_urgent";
export type EmergencyTriageStatus = "waiting" | "in_treatment" | "admitted" | "discharged" | "lwbs";
export type EmergencyDisposition = "admit" | "discharge" | "lwbs" | "transfer";

export interface EmergencyTriageOut {
  id: string;
  facility_id: string;
  patient_id: string;
  visit_id: string;
  acuity_level: EmergencyAcuity;
  chief_complaint: string;
  triage_notes: string | null;
  assigned_doctor_id: string | null;
  assigned_bay: string | null;
  status: EmergencyTriageStatus;
  triaged_at: string;
  triaged_by: string;
  clinician_seen_at: string | null;
  disposition: EmergencyDisposition | null;
  disposition_at: string | null;
  disposition_notes: string | null;
  door_to_clinician_minutes: number | null;
  patient_name?: string | null;
  patient_identifier?: string | null;
  patient_age_years?: number | null;
  patient_sex?: string | null;
  visit_number?: string | null;
  arrived_at?: string | null;
  doctor_name?: string | null;
}

export interface EmergencyMetricsOut {
  active_census: number;
  waiting_count: number;
  in_treatment_count: number;
  boarding_count?: number;
  resuscitation_count: number;
  emergent_count: number;
  urgent_count: number;
  non_urgent_count: number;
  avg_door_to_clinician_minutes: number | null;
  /** Left without being seen, and arrivals, over the last 24 hours. */
  lwbs_count: number;
  arrivals_count: number;
  awaiting_triage_count?: number;
  door_to_clinician_window_hours?: number | null;
  facility_id?: string;
  generated_at?: string;
  total_census?: number;
  lwbs_rate?: number;
}

export interface EmergencyTriageCreateInput {
  patient_id: string;
  visit_id: string;
  acuity_level: EmergencyAcuity;
  chief_complaint: string;
  triage_notes?: string | null;
  assigned_doctor_id?: string | null;
  assigned_bay?: string | null;
}

export interface EmergencyTriageUpdateInput {
  status?: EmergencyTriageStatus | null;
  assigned_doctor_id?: string | null;
  assigned_bay?: string | null;
  clinician_seen_at?: string | null;
  clinician_seen?: boolean;
  disposition?: EmergencyDisposition | null;
  disposition_notes?: string | null;
  confirm_high_acuity_discharge?: boolean;
}

export function listEmergencyTriages(status?: string): Promise<EmergencyTriageOut[]> {
  if (status) {
    return api<EmergencyTriageOut[]>(`/emergency/triages?status=${encodeURIComponent(status)}`);
  }
  return api<EmergencyTriageOut[]>("/emergency/triages");
}


export function getEmergencyMetrics(): Promise<EmergencyMetricsOut> {
  return api<EmergencyMetricsOut>("/emergency/metrics");
}

export function createEmergencyTriage(
  payload: EmergencyTriageCreateInput
): Promise<EmergencyTriageOut> {
  return api<EmergencyTriageOut>("/emergency/triages", {
    method: "POST",
    body: JSON.stringify(payload),
    idempotencyKey: newIdempotencyKey(),
  });
}

export function reTriageEmergencyPatient(
  triageId: string,
  newAcuity: EmergencyAcuity,
  reason: string
): Promise<EmergencyTriageOut> {
  return api<EmergencyTriageOut>(`/emergency/triages/${triageId}/re-triage`, {
    method: "POST",
    body: JSON.stringify({
      new_acuity: newAcuity,
      reason: reason.trim(),
    }),
    idempotencyKey: newIdempotencyKey(),
  });
}

export function updateEmergencyTriage(
  triageId: string,
  payload: EmergencyTriageUpdateInput
): Promise<EmergencyTriageOut> {
  return api<EmergencyTriageOut>(`/emergency/triages/${triageId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
    idempotencyKey: newIdempotencyKey(),
  });
}


