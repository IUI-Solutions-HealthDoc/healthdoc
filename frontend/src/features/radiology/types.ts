/** Mirrors backend app/radiology/schemas.py. */

/** radiology_order_items.status — placed -> scheduled -> scanned -> reporting -> released. */
export type RadiologyStatus =
  | "placed"
  | "scheduled"
  | "scanned"
  | "reporting"
  | "released"
  | "cancelled";

export type Modality = "xray" | "ct" | "mri" | "usg" | "mammo";

export interface RadiologyOrderItem {
  id: string;
  order_id: string;
  accession_number: string;
  modality: Modality | string;
  scan_type: string;
  machine_id: string | null;
  pacs_study_uid: string | null;
  scheduled_at: string | null;
  scan_completed_at: string | null;
  status: RadiologyStatus | string;
  created_at: string;
  /** 0106: in_house, or outsourced to partner_lab. */
  processing?: "in_house" | "outsourced" | string;
  partner_lab?: string | null;
  clinical_indication?: string | null;
  contrast_used?: boolean;
  radiation_dose?: string | null;
  is_critical_finding?: boolean;
  priority?: string | null;
  patient_id?: string | null;
  patient_name?: string | null;
  patient_uhid?: string | null;
  patient_age_years?: number | null;
  patient_sex?: string | null;
}

export interface RadiologyOrderItemList {
  items: RadiologyOrderItem[];
  page: number;
  page_size: number;
  total: number;
  stage_counts?: Record<string, number> | null;
}

/** radiology_reports — append-only and versioned, like lab_results. */
export interface RadiologyReport {
  id: string;
  radiology_order_item_id: string;
  version: number;
  is_current: boolean;
  findings: string;
  impression: string;
  status: string;
  is_critical?: boolean;
  created_by: string;
  created_at: string;
  /** Turnaround: report created_at minus scan_completed_at. Signed reports only. */
  tat_minutes: number | null;
}

export interface RadiologyReportHistory {
  items: RadiologyReport[];
}

export interface RadiologyAttachment {
  id: string;
  facility_id: string;
  order_id: string;
  order_item_id: string | null;
  file_name: string;
  file_size_bytes: number;
  mime_type: string;
  checksum_sha256: string;
  storage_bucket: string;
  uploaded_by: string;
  created_at: string;
}

export interface RadiologyAttachmentList {
  items: RadiologyAttachment[];
  total: number;
}
