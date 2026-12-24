import { api } from "@/lib/api";

// Every type ABDM's M3 cases may ask for, not only the ones HealthDoc builds,
// and Invoice, the billing type of NHA's HMIS FAQ.
export const HI_TYPES = [
  "OPConsultation", "Prescription", "DiagnosticReport", "DischargeSummary",
  "ImmunizationRecord", "HealthDocumentRecord", "WellnessRecord", "Invoice",
] as const;
export type HiType = (typeof HI_TYPES)[number];
/** Mirrors PURPOSES in the backend's hiu/gateway.py. */
export const PURPOSES = ["CAREMGT", "PATRQT", "BTG"] as const;
export type Purpose = (typeof PURPOSES)[number];
export interface ExternalRecord {
  id: string; hi_type: string | null; source_hip_id: string | null;
  document_at: string | null; status: string; available: boolean;
}
export interface Artefact {
  id: string; status: string; source_name: string | null;
  /** What the patient granted, which may differ from what was asked. */
  hi_types: string[]; date_range_from: string | null; date_range_to: string | null;
  expires_at: string | null;
}
export interface ConsentRequest {
  id: string; status: string; delivery_status: string | null;
  abha_address: string; purpose_code: string;
  requested_at: string; granted_at: string | null;
  /** When `status` took effect; null where nothing recorded it. */
  status_at: string | null;
  hi_types: string[]; date_range_from: string; date_range_to: string; requested_expiry: string;
  artefacts: Artefact[];
  transfers: { id: string; status: string; delivery_status: string | null;
    received_pages: number; expected_pages: number | null; records: ExternalRecord[] }[];
}
export interface Workspace {
  patient_id: string; patient_name: string; abha_address: string | null; abha_number: string | null;
  identity_verified: boolean; requester_ready: boolean; sandbox_test_requester?: boolean;
  requests: ConsentRequest[]; next_offset: number | null;
}
export interface ConsentInput {
  patient_id: string; abha_address: string; purpose_code: Purpose;
  hi_types: HiType[]; date_range_from: string; date_range_to: string; requested_expiry: string;
}
export const loadWorkspace = (id: string, offset = 0, signal?: AbortSignal) =>
  api<Workspace>(`/abdm/hiu/patients/${id}/workspace?offset=${offset}`, { signal, cache: "no-store" });
export const askConsent = (body: ConsentInput, key: string) =>
  api<{ id: string; status: string }>("/abdm/hiu/consent-requests", { method: "POST", body: JSON.stringify(body), idempotencyKey: key });
export const askRecords = (id: string, key: string) =>
  api<{ id: string; status: string }>(`/abdm/hiu/artefacts/${id}/health-information`, { method: "POST", idempotencyKey: key });
export const loadRecord = (id: string, signal?: AbortSignal) =>
  api<Record<string, unknown>>(`/abdm/hiu/records/${id}`, { signal, cache: "no-store" });
