import { api } from "@/lib/api";

/** An appointment a patient asked for from the portal, waiting for the desk. */
export interface AppointmentRequest {
  id: string;
  patient_name: string | null;
  patient_uhid: string | null;
  patient_age_years?: number | null;
  patient_mobile_masked?: string | null;
  department_id: string;
  department_name: string | null;
  preferred_date: string;
  session: "morning" | "afternoon";
  is_teleconsult: boolean;
  reason: string | null;
  status: string;
  created_at: string;
}

export interface ConfirmRequestBody {
  start_time: string;
  appointment_date: string | null;
  doctor_user_id: string;
  outside_session_agreed?: boolean;
}

// Matches requests.SESSION_HOURS on the server; 12:00-12:59 is both, 13:00 is afternoon.
export const SESSION_HOURS = { morning: ["00:00", "12:59"], afternoon: ["12:00", "23:59"] } as const;

export function listAppointmentRequests(): Promise<AppointmentRequest[]> {
  return api<AppointmentRequest[]>("/appointments/requests?status=requested");
}

export function confirmAppointmentRequest(id: string, body: ConfirmRequestBody, idempotencyKey: string) {
  return api(`/appointments/requests/${id}/confirm`, { method: "POST", idempotencyKey, body: JSON.stringify(body) });
}

export function declineAppointmentRequest(id: string, reason: string, idempotencyKey: string) {
  return api(`/appointments/requests/${id}/decline`, { method: "POST", idempotencyKey, body: JSON.stringify({ reason }) });
}
