import type { GrievanceStatus, GrievanceType } from "@/features/dpdp/types";
import { api } from "@/lib/api";

export interface PortalBinding {
  id: string;
  patient_id: string;
  verification_method: "abha_otp" | "in_person_document";
  verified_at: string;
}

export interface PortalAbha {
  patient_id: string;
  abha_number: string | null;
  linked_at: string | null;
  linked: boolean;
}

export interface PortalConsent {
  id: string;
  purpose_code: string;
  purpose_description: string | null;
  status: string;
  granted_at: string;
  expires_at: string | null;
  scope: string[] | null;
  channel: string;
}

export interface PortalAccessItem {
  accessed_at: string;
  staff_name: string | null;
  role: string | null;
  resource_type: string | null;
  purpose_code: string | null;
  access_channel: string;
  emergency_access: boolean;
}

export interface PortalAccessHistory {
  total: number;
  limit: number;
  offset: number;
  items: PortalAccessItem[];
}

export interface PortalDashboard {
  binding: PortalBinding;
  abha: PortalAbha;
  consents: PortalConsent[];
  accessHistory: PortalAccessHistory;
}

export async function getPortalAccessHistory(includeSelf = false): Promise<PortalAccessHistory> {
  if (includeSelf) {
    return api<PortalAccessHistory>(
      "/patient-portal/me/access-history?limit=50&offset=0&include_self=true",
    );
  }
  return api<PortalAccessHistory>("/patient-portal/me/access-history?limit=50&offset=0");
}

export async function getPortalDashboard(includeSelf = false): Promise<PortalDashboard> {
  const [binding, abha, consents, accessHistory] = await Promise.all([
    api<PortalBinding>("/patient-portal/binding"),
    api<PortalAbha>("/patient-portal/me/abha"),
    api<PortalConsent[]>("/patient-portal/me/consents"),
    getPortalAccessHistory(includeSelf),
  ]);
  return { binding, abha, consents, accessHistory };
}

export interface PortalDocumentItem {
  id: string;
  document_type: "prescription" | "lab_report" | "radiology" | "discharge_summary" | "vaccine";
  title: string;
  date: string;
  doctor_name: string | null;
  facility_name: string | null;
  status: string;
  summary: string;
  details?: Record<string, unknown> | null;
}

export interface PortalDocumentsOut {
  total: number;
  limit: number;
  offset: number;
  items: PortalDocumentItem[];
}

export interface PortalDocumentDetail {
  id: string;
  document_type: string;
  title: string;
  date: string;
  doctor_name: string | null;
  facility_name: string | null;
  facility_address: string | null;
  patient_uhid: string | null;
  patient_thid: string | null;
  patient_name: string;
  patient_age_gender: string | null;
  status: string;
  summary: string;
  content: Record<string, unknown>;
  verified_at: string | null;
}

export async function getPortalDocuments(category?: string): Promise<PortalDocumentsOut> {
  if (category && category !== "all") {
    return api<PortalDocumentsOut>(`/patient-portal/me/documents?category=${encodeURIComponent(category)}`);
  }
  return api<PortalDocumentsOut>("/patient-portal/me/documents");
}

export async function getPortalDocumentDetail(
  docType: string,
  docId: string,
): Promise<PortalDocumentDetail> {
  return api<PortalDocumentDetail>(
    `/patient-portal/me/documents/${encodeURIComponent(docType)}/${encodeURIComponent(docId)}`,
  );
}


export interface PortalDepartment {
  id: string;
  name: string;
  name_hi: string | null;
}

export interface PortalAppointmentRequest {
  id: string;
  department_name: string;
  preferred_date: string;
  session: "morning" | "afternoon";
  is_teleconsult: boolean;
  reason: string | null;
  status: "requested" | "confirmed" | "declined" | "withdrawn";
  decline_reason: string | null;
  created_at: string;
  appointment_date: string | null;
  start_time: string | null;
  doctor_name: string | null;
  teleconsult_status: string | null;
  appointment_status?: string | null;
  cancellation_reason?: string | null;
}

export function listPortalDepartments(): Promise<PortalDepartment[]> {
  return api<PortalDepartment[]>("/patient-portal/me/appointment-departments");
}

export function listPortalAppointmentRequests(): Promise<PortalAppointmentRequest[]> {
  return api<PortalAppointmentRequest[]>("/patient-portal/me/appointment-requests");
}

export function requestPortalAppointment(
  body: { department_id: string; preferred_date: string; session: "morning" | "afternoon"; is_teleconsult: boolean; reason: string | null },
  idempotencyKey: string,
): Promise<PortalAppointmentRequest> {
  return api<PortalAppointmentRequest>("/patient-portal/me/appointment-requests", {
    method: "POST", idempotencyKey, body: JSON.stringify(body),
  });
}

export function cancelPortalAppointment(id: string, reason: string | null): Promise<PortalAppointmentRequest> {
  return api<PortalAppointmentRequest>(`/patient-portal/me/appointment-requests/${id}/cancel-appointment`, {
    method: "POST", idempotencyKey: null, body: JSON.stringify({ reason }),
  });
}

export function withdrawPortalAppointmentRequest(id: string): Promise<PortalAppointmentRequest> {
  return api<PortalAppointmentRequest>(`/patient-portal/me/appointment-requests/${id}/withdraw`, {
    method: "POST", idempotencyKey: null,
  });
}

export interface PortalConcern {
  id: string;
  number: string;
  concern_type: GrievanceType;
  description: string;
  status: GrievanceStatus;
  created_at: string;
  answer_by: string;
  resolution: string | null;
}

export interface PortalDataProtection {
  /** Both null when the hospital has published no officer. */
  officer_name: string | null;
  officer_contact: string | null;
  response_days: number;
  concerns: PortalConcern[];
}

export function getPortalDataProtection(): Promise<PortalDataProtection> {
  return api<PortalDataProtection>("/patient-portal/me/data-protection");
}

export function raisePortalConcern(
  body: { concern_type: GrievanceType; description: string },
  idempotencyKey: string,
): Promise<PortalConcern> {
  return api<PortalConcern>("/patient-portal/me/concerns", {
    method: "POST", idempotencyKey, body: JSON.stringify(body),
  });
}
