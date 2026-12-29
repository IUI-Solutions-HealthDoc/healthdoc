import type { MessageKey } from "@/lib/i18n";
import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";

export interface PatientDemographics {
  ageYears?: number | null;
  sex?: string | null;
}

export interface WardEligibility {
  eligible: boolean;
  reason: string | null;
}

type Say = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** English for callers without a locale; screens pass their `t`. */
const inEnglish: Say = (key, vars) =>
  ({
    "ipd.wardFemaleOnly": "Female patients only",
    "ipd.wardMaleOnly": "Male patients only",
    "ipd.wardSexOnly": `${vars?.sex} patients only`,
    "ipd.wardMinAge": `Min age ${vars?.years}y`,
    "ipd.wardMaxAge": `Max age ${vars?.years}y`,
  })[key as string] ?? key;

/**
 * Mirrors backend ward demographic rules (`min_age_years`, `max_age_years`,
 * `allowed_sex`) so clinicians see immediately why a ward is ineligible before
 * submitting an admission or clinical disposition.
 */
export function evaluateWardEligibility(
  ward: Pick<Ward, "min_age_years" | "max_age_years" | "allowed_sex">,
  patient: PatientDemographics,
  say: Say = inEnglish,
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
    reasons.push(
      allowedSex === "female" ? say("ipd.wardFemaleOnly")
      : allowedSex === "male" ? say("ipd.wardMaleOnly")
      : say("ipd.wardSexOnly", { sex: allowedSex }),
    );
  }

  const age = patient.ageYears;
  if (typeof age === "number" && Number.isFinite(age)) {
    if (ward.min_age_years != null && age < ward.min_age_years) {
      reasons.push(say("ipd.wardMinAge", { years: ward.min_age_years }));
    }
    if (ward.max_age_years != null && age > ward.max_age_years) {
      reasons.push(say("ipd.wardMaxAge", { years: ward.max_age_years }));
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
  say: Say = inEnglish,
): Array<{ ward: T; eligibility: WardEligibility }> {
  const annotated = wards.map((ward) => ({
    ward,
    eligibility: evaluateWardEligibility(ward, patient, say),
  }));
  return annotated.sort((a, b) => Number(b.eligibility.eligible) - Number(a.eligibility.eligible));
}
