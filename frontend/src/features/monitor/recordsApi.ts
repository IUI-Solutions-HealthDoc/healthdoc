/** Control-room patient records, diagnostics and ward services (GET /monitor/records|diagnostics|services). */
import { api } from "@/lib/api";

export interface FacilityChoice { id: string; facility_id?: string; name: string }

export interface RecordMedicine {
  medicine: string; dosage: string | null; frequency: string | null; duration_days: number | null; route: string | null;
  dispense_status: string; quantity_dispensed: string | null; stopped?: boolean;
}
export interface RecordLab {
  test: string; status: string; processing: string; partner_lab: string | null; ordered_at: string;
  result: Record<string, unknown> | null;
}
export interface RecordImaging {
  study: string; modality: string; status: string; processing: string; partner_lab: string | null; ordered_at: string;
  findings: string | null; impression: string | null;
}
export interface PatientRecord {
  visit_id: string; visit_number: string | null; visit_type: string; status: string; department: string | null; department_hi?: string | null;
  arrived_at: string; seen_at: string | null; consultation_ended_at: string | null;
  wait_minutes: number | null; consultation_minutes: number | null; doctors: string[]; chief_complaint: string | null;
  patient_id: string | null; patient_name: string; patient_uhid: string | null; patient_age_years: number | null; patient_sex: string | null;
  diagnoses: string[]; medicines: RecordMedicine[]; lab_tests: RecordLab[]; imaging: RecordImaging[];
  admission: { status: string; admitted_at: string; ward: string; bed: string } | null;
}
export interface PatientRecords {
  facility_id: string; facility_name: string; date_from: string; date_to: string;
  facilities: FacilityChoice[]; doctors: { id: string; name: string }[];
  summary: {
    visits: number; patients: number; opd: number; ipd: number; day_care?: number; emergency?: number; seen: number; median_wait_minutes: number | null;
    medicines: number; medicines_dispensed: number; lab_tests: number; imaging: number; outsourced: number; results_pending: number;
  };
  /** One page of the visits; the summary counts all of them. */
  records: PatientRecord[]; total: number; page: number; page_size: number; named: boolean;
  /** When the open records close again; null where names are hidden and no reason is asked. */
  access_expires_at: string | null;
}

export function getPatientRecords(p: {
  facilityId?: string;
  district?: string | null;
  dateFrom: string;
  dateTo: string;
  doctorId?: string;
  q?: string;
  page: number;
  pageSize: number;
}): Promise<PatientRecords> {
  const query = new URLSearchParams({
    date_from: p.dateFrom, date_to: p.dateTo, page: String(p.page), page_size: String(p.pageSize),
  });
  if (p.facilityId) query.set("facility_id", p.facilityId);
  if (p.district) query.set("district", p.district);
  if (p.doctorId) query.set("doctor_user_id", p.doctorId);
  if (p.q) query.set("q", p.q);
  return api<PatientRecords>(`/monitor/records?${query.toString()}`);
}

/** The shortest reason the server accepts for opening named records. */
export const RECORD_REASON_MIN = 20;

/** Opens one hospital's named records for an hour; the hospital sees who and why. */
export function openRecordAccess(
  facilityId: string,
  reason: string,
  idempotencyKey: string,
): Promise<{ facility_id: string; granted_at: string; expires_at: string }> {
  return api("/monitor/records/access", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ facility_id: facilityId, reason }),
  });
}

export interface MonitorDiagnostics {
  start: string; end: string;
  totals: { pathology: number; imaging: number; in_house: number; outsourced: number; pending: number; done: number };
  by_category: Record<string, number>; by_modality: Record<string, number>; by_partner: Record<string, number>;
  top_tests: { category: string; name: string; count: number }[];
  facilities: { facility_id: string; name: string; pathology: number; imaging: number; in_house: number; outsourced: number; pending: number; done: number }[];
  daily: { day: string; pathology: number; imaging: number; outsourced: number }[];
  turnaround: Record<string, number | null>;
}

export function getMonitorDiagnostics(
  district: string | null,
  days: number,
  facilityId?: string | null,
): Promise<MonitorDiagnostics> {
  const query = new URLSearchParams({ days: String(days) });
  if (district) query.set("district", district);
  if (facilityId) query.set("facility_id", facilityId);
  return api<MonitorDiagnostics>(`/monitor/diagnostics?${query.toString()}`);
}

export interface MonitorServices {
  facility_id: string; facility_name: string; facilities: FacilityChoice[];
  wards: { ward: string; total: number; usable?: number; occupied: number; vacant: number; cleaning: number; maintenance: number; reserved: number }[];
  housekeeping: {
    open: { task: string; status: string; priority: string; requested_at: string; assigned_to: string | null; ward: string; bed: string | null; waiting_minutes: number | null }[];
    done_today: number;
  };
  kitchen: { active_diets: Record<string, number>; meals_today: Record<string, Record<string, number>> };
  laundry_last_7_days: Record<string, number>;
  equipment: { name: string; category: string; location: string | null; asset_tag: string | null; is_critical: boolean; status: string; status_since: string; reason: string | null }[];
  roster_today: { department: string; staff: string; designation: string | null; shift: string; on_duty: boolean }[];
}

export function getMonitorServices(facilityId?: string, district?: string | null): Promise<MonitorServices> {
  const query = new URLSearchParams();
  if (facilityId) query.set("facility_id", facilityId);
  if (district) query.set("district", district);
  const qs = query.toString();
  return api<MonitorServices>(qs ? `/monitor/services?${qs}` : "/monitor/services");
}
