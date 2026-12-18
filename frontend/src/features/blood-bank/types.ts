export type BloodGroup = "A+" | "A-" | "B+" | "B-" | "AB+" | "AB-" | "O+" | "O-";
export type BloodComponentType = "whole_blood" | "packed_rbc" | "ffp" | "platelets" | "cryoprecipitate";
export type BloodUnitStatus = "quarantined" | "available" | "reserved" | "issued" | "expired" | "discarded";
export type ScreeningStatus = "pending" | "passed" | "failed";

export interface BloodDonor {
  id: string;
  donor_number?: string;
  full_name: string;
  age?: number;
  age_years?: number;
  gender?: string;
  sex?: string;
  blood_group: string;
  rh_factor?: string;
  contact_phone?: string | null;
  mobile?: string | null;
  email?: string | null;
  weight_kg?: number | null;
  hemoglobin_g_dl?: number | null;
  is_eligible: boolean;
  ineligibility_reason?: string | null;
  remarks?: string | null;
  last_donation_date?: string | null;
  next_eligible_date?: string | null;
  created_at?: string;
}

export interface BloodDonorCreate {
  full_name: string;
  age_years: number;
  sex: string;
  blood_group: string;
  mobile?: string | null;
  weight_kg: number | null;
  hemoglobin_g_dl: number | null;
  last_donation_date?: string | null;
  remarks?: string | null;
}

export interface BloodDonorUpdate {
  weight_kg?: number | null;
  hemoglobin_g_dl?: number | null;
  last_donation_date?: string | null;
  remarks?: string | null;
  mobile?: string | null;
}

export interface BloodUnit {
  id: string;
  unit_number?: string;
  bag_number?: string;
  donor_id: string | null;
  blood_group: string;
  rh_factor?: string;
  component_type?: string;
  parent_unit_id?: string | null;
  volume_ml: number;
  collection_date?: string;
  collected_at?: string;
  expiry_date: string;
  status: string;
  screening_status: string;
  screening_details?: Record<string, string> | null;
  discard_reason?: string | null;
  facility_id?: string;
  issued_to_patient_id?: string | null;
}

export function formatBloodGroup(bg: string, rh?: string): string {
  if (rh) return `${bg}${rh}`;
  if (!bg) return "—";
  const normalized = bg.toUpperCase();
  if (normalized.includes("_POS") || normalized.includes("+")) {
    return normalized.replace("_POS", "+");
  }
  if (normalized.includes("_NEG") || normalized.includes("-")) {
    return normalized.replace("_NEG", "-");
  }
  return bg;
}

export function formatComponentType(component?: string | null): string {
  switch (component) {
    case "whole_blood":
      return "Whole Blood";
    case "packed_rbc":
      return "Packed RBC";
    case "ffp":
      return "FFP";
    case "platelets":
      return "Platelets";
    case "cryoprecipitate":
      return "Cryoprecipitate";
    default:
      return component ? component.replace(/_/g, " ") : "Whole Blood";
  }
}

export interface BloodUnitCreate {
  bag_number: string;
  donor_id: string;
  blood_group: string;
  volume_ml: number;
  expiry_date: string;
  screening_status: ScreeningStatus;
  component_type?: BloodComponentType;
  screening_details?: Record<string, string> | null;
}

export interface BloodUnitUpdate {
  screening_status?: ScreeningStatus;
  screening_details?: Record<string, string> | null;
  status?: BloodUnitStatus;
  discard_reason?: string | null;
  expiry_date?: string | null;
}

export interface BloodComponentSplitRequest {
  components: Array<{
    bag_number: string;
    component_type: "packed_rbc" | "ffp" | "platelets" | "cryoprecipitate";
    volume_ml: number;
    expiry_date: string;
  }>;
}

export interface BloodCrossmatch {
  id: string;
  request_id?: string | null;
  patient_id: string;
  unit_id: string;
  compatibility_result: "compatible" | "incompatible" | "conditional" | "pending";
  crossmatched_by?: string;
  crossmatched_by_staff_id?: string;
  crossmatched_at: string;
  status?: "reserved" | "issued" | "cancelled";
  issued_to_ward?: string | null;
  issued_at: string | null;
  adverse_reactions?: string | null;
  notes: string | null;
  patient_name?: string | null;
  patient_uhid?: string | null;
  bag_number?: string | null;
  unit_number?: string | null;
  blood_group?: string | null;
  component_type?: string | null;
  unit_status?: string | null;
}

export interface BloodCrossmatchCreate {
  patient_id: string;
  unit_id: string;
  compatibility_result: "compatible" | "incompatible";
  recipient_blood_group?: string | null;
  issue_directly?: boolean;
  notes?: string | null;
}

export interface BloodIssueRequest {
  crossmatch_id: string;
  adverse_reactions?: string | null;
  notes?: string | null;
}

export interface BloodReactionRequest {
  adverse_reactions: string;
  severity?: "mild" | "moderate" | "severe" | "life_threatening";
  notes?: string | null;
}
