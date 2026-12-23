import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";

export interface PatientDemographics {
  ageYears?: number | null;
  sex?: string | null;
}

export interface WardEligibility {
  eligible: boolean;
  reason: string | null;
}

/**
 * Mirrors backend ward demographic rules (`min_age_years`, `max_age_years`,
 * `allowed_sex`) so clinicians see immediately why a ward is ineligible before
 * submitting an admission or clinical disposition.
 */
export function evaluateWardEligibility(
  ward: Pick<Ward, "min_age_years" | "max_age_years" | "allowed_sex">,
  patient: PatientDemographics,
): WardEligibility {
  const reasons: string[] = [];

  const allowedSex = (ward.allowed_sex ?? "").trim().toLowerCase();
  const patientSex = (patient.sex ?? "").trim().toLowerCase();
  if (
    allowedSex &&
    allowedSex !== "any" &&
    patientSex &&
    patientSex !== "unknown" &&
    patientSex !== allowedSex
  ) {
    reasons.push(allowedSex === "female" ? "Female patients only" : allowedSex === "male" ? "Male patients only" : `${allowedSex} patients only`);
  }

  const age = patient.ageYears;
  if (typeof age === "number" && Number.isFinite(age)) {
    if (ward.min_age_years != null && age < ward.min_age_years) {
      reasons.push(`Min age ${ward.min_age_years}y`);
    }
    if (ward.max_age_years != null && age > ward.max_age_years) {
      reasons.push(`Max age ${ward.max_age_years}y`);
    }
  }

  return {
    eligible: reasons.length === 0,
    reason: reasons.length > 0 ? reasons.join(", ") : null,
  };
}

export function sortWardsByEligibility<T extends Pick<Ward, "min_age_years" | "max_age_years" | "allowed_sex">>(
  wards: T[],
  patient: PatientDemographics,
): Array<{ ward: T; eligibility: WardEligibility }> {
  const annotated = wards.map((ward) => ({
    ward,
    eligibility: evaluateWardEligibility(ward, patient),
  }));
  return annotated.sort((a, b) => Number(b.eligibility.eligible) - Number(a.eligibility.eligible));
}
