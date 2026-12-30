export interface LabOrderItem {
  id: string;
  order_id: string;
  accession_number: string;
  test_code: string | null;
  test_name: string;
  sample_type: string;
  barcode: string | null;
  collected_at: string | null;
  department_id: string | null;
  status: "placed" | "in_progress" | "completed" | "released" | string;
  estimated_minutes: number | null;
  specimen_status?: "pending_collection" | "collected" | "received" | "rejected" | "recollected" | string;
  rejection_reason?: string | null;
  recollected_from_id?: string | null;
  created_at: string;
  /** 0106: in_house, or outsourced to partner_lab. */
  processing?: "in_house" | "outsourced" | string;
  partner_lab?: string | null;
  patient_id?: string | null;
  patient_name?: string | null;
  patient_uhid?: string | null;
  patient_age_years?: number | null;
  patient_sex?: string | null;
  order_number?: string | null;
  priority?: string | null;
  ordered_at?: string | null;
  ordered_by_name?: string | null;
}

export interface LabSpecimenEvent {
  id: string;
  lab_order_item_id: string;
  event_type: "collected" | "received" | "rejected" | "recollected" | string;
  rejection_reason: string | null;
  notes: string | null;
  performed_by: string;
  created_at: string;
}

export interface CriticalAlert {
  id: string;
  facility_id: string;
  patient_id: string;
  visit_id: string | null;
  order_id: string;
  test_code: string;
  analyte_code: string;
  analyte_name: string;
  value: number;
  unit: string | null;
  critical_low: number | null;
  critical_high: number | null;
  severity: string;
  status: "unacknowledged" | "acknowledged" | string;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  acknowledgement_note: string | null;
  created_at: string;
  patient_name?: string | null;
  patient_uhid?: string | null;
  ward_name?: string | null;
  accession_number?: string | null;
  /** The lab took this value back before release and enters it again. */
  taken_back?: boolean;
}

export interface CriticalAlertList {
  items: CriticalAlert[];
  cursor: string | null;
  total: number;
}

export interface LabOrderItemList {
  items: LabOrderItem[];
  page: number;
  page_size: number;
  total: number;
}

export interface LabResult {
  id: string;
  lab_order_item_id: string;
  version: number;
  is_current: boolean;
  result_data: Record<string, unknown>;
  remarks: string | null;
  amendment_reason: string | null;
  status: "preliminary" | "final" | "corrected" | string;
  created_by: string;
  created_by_name?: string | null;
  /** Who approved it, for a corrected result. */
  approved_by_name?: string | null;
  created_at: string;
  tat_minutes: number | null;
}

/** A change to a released result: waiting for, or decided by, a second person. */
export interface LabCorrection {
  id: string;
  lab_order_item_id: string;
  accession_number: string;
  test_name: string;
  patient_name: string | null;
  patient_uhid: string | null;
  status: "pending" | "approved" | "rejected";
  amendment_reason: string;
  requested_at: string;
  requested_by_name: string | null;
  decided_at: string | null;
  decided_by_name: string | null;
  decision_note: string | null;
  /** Null outside the lab. */
  released_data: Record<string, unknown> | null;
  proposed_data: Record<string, unknown> | null;
  remarks: string | null;
  can_approve: boolean;
  can_reject: boolean;
  /** Nobody else here has a title that may approve it. */
  approver_exists: boolean;
}

export interface LabResultHistory {
  items: LabResult[];
  pending_correction?: LabCorrection | null;
}

export interface CriticalLabAlert {
  lab_order_item_id: string;
  accession_number: string;
}

export interface LabAnalyte {
  id: string;
  test_code: string;
  analyte_code: string;
  analyte_name: string;
  value_type: "numeric" | "text" | string;
  unit: string | null;
  reference_low: number | null;
  reference_high: number | null;
  critical_low: number | null;
  critical_high: number | null;
  is_required: boolean;
  version: number;
}

export interface LabAnalyteList {
  items: LabAnalyte[];
}


export interface LabWorklistParams {
  page?: number;
  page_size?: number;
  status?: string;
  search?: string;
}

export interface LabTatByTest {
  test_name: string;
  sample_count: number;
  avg_tat_minutes: number | null;
  median_tat_minutes: number | null;
}

export interface LabStatusCount {
  status: string;
  count: number;
}

export interface LabPanicFrequency {
  test_name: string;
  critical_count: number;
  total_count: number;
  panic_rate_pct: number;
}

export interface LabMisSummary {
  date_from: string;
  date_to: string;
  tat_by_test: LabTatByTest[];
  order_counts_by_status: LabStatusCount[];
  total_orders: number;
  total_results: number;
  panic_frequency: LabPanicFrequency[];
}
