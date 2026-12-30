/** A doctor's own patients, what they prescribed and ordered, per day (GET /doctor-view). */
import { api } from "@/lib/api";

export interface DoctorSummary {
  id: string;
  name: string;
  designation: string | null;
  department: string | null;
}

export interface DayFigures {
  day: string;
  patients: number;
  opd: number;
  ipd: number;
  other_visits: number;
  prescriptions: number;
  medicines: number;
  lab_tests: number;
  imaging: number;
  outsourced: number;
}

export interface PatientSeen {
  encounter_id: string;
  visit_id: string;
  seen_at: string;
  visit_type: string;
  visit_number: string;
  patient_id: string;
  patient_name: string | null;
  patient_uhid: string | null;
  patient_age_years: number | null;
  patient_sex: string | null;
  chief_complaint: string | null;
  diagnoses: string[];
  medicines: { medicine_name: string; dosage: string | null; frequency: string | null; duration_days: number | null; route: string | null; stopped?: boolean }[];
  diagnostics: { category: string; name: string; status: string; processing: string; partner_lab: string | null }[];
}

export interface DoctorPatients {
  doctor: DoctorSummary;
  date_from: string;
  date_to: string;
  daily: DayFigures[];
  totals: DayFigures;
  patients: PatientSeen[];
  truncated: boolean;
}

export function getDoctorPatients(dateFrom: string, dateTo: string, doctorId?: string): Promise<DoctorPatients> {
  const query = new URLSearchParams({ date_from: dateFrom, date_to: dateTo });
  if (doctorId) query.set("doctor_user_id", doctorId);
  return api<DoctorPatients>(`/doctor-view/patients?${query.toString()}`);
}

export function listDoctors(): Promise<DoctorSummary[]> {
  return api<DoctorSummary[]>("/doctor-view/doctors");
}
