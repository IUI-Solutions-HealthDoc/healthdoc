import type { MessageKey } from "@/lib/i18n";

/**
 * Usual vital signs at rest and awake, by age. They only warn: a reading
 * outside them is often the reason the patient is here, so it is always saved.
 * What is refused is what no patient can have (the limits of VitalsCreate in
 * backend/app/nursing/schemas.py).
 *
 * Children: pulse, breathing and blood pressure from the PALS table (American
 * Red Cross, PALS Pediatric Systematic Assessment, 2025). Newborn temperature:
 * ICMR Standard Treatment Workflow "Thermal care of newborn". Adults: NEWS2
 * (Royal College of Physicians) for breathing and temperature, and 140/90 mmHg
 * as the start of high blood pressure.
 */
export type RangedVital = "temp_c" | "pulse_bpm" | "resp_rate" | "bp_systolic" | "bp_diastolic" | "spo2_pct";
export type VitalAgeGroup = "newborn" | "infant" | "child1to2" | "child3to5" | "child6to12" | "child13to17" | "adult";

type Range = readonly [low: number, high: number];

const TEMPERATURE: Range = [36.1, 38];
const OXYGEN: Range = [95, 100];

export const USUAL_VITALS: Record<VitalAgeGroup, Record<RangedVital, Range>> = {
  newborn: { temp_c: [36.5, 37.5], pulse_bpm: [100, 205], resp_rate: [30, 60], bp_systolic: [60, 90], bp_diastolic: [30, 60], spo2_pct: OXYGEN },
  infant: { temp_c: TEMPERATURE, pulse_bpm: [100, 180], resp_rate: [30, 53], bp_systolic: [72, 104], bp_diastolic: [37, 56], spo2_pct: OXYGEN },
  child1to2: { temp_c: TEMPERATURE, pulse_bpm: [98, 140], resp_rate: [22, 37], bp_systolic: [86, 106], bp_diastolic: [42, 63], spo2_pct: OXYGEN },
  child3to5: { temp_c: TEMPERATURE, pulse_bpm: [80, 120], resp_rate: [20, 29], bp_systolic: [89, 112], bp_diastolic: [46, 72], spo2_pct: OXYGEN },
  child6to12: { temp_c: TEMPERATURE, pulse_bpm: [75, 118], resp_rate: [18, 25], bp_systolic: [97, 120], bp_diastolic: [57, 80], spo2_pct: OXYGEN },
  child13to17: { temp_c: TEMPERATURE, pulse_bpm: [60, 100], resp_rate: [12, 20], bp_systolic: [110, 131], bp_diastolic: [64, 83], spo2_pct: OXYGEN },
  adult: { temp_c: TEMPERATURE, pulse_bpm: [60, 100], resp_rate: [12, 20], bp_systolic: [90, 139], bp_diastolic: [60, 89], spo2_pct: OXYGEN },
};

export const VITAL_AGE_GROUP_KEYS: Record<VitalAgeGroup, MessageKey> = {
  newborn: "vitals.age.newborn",
  infant: "vitals.age.infant",
  child1to2: "vitals.age.child1to2",
  child3to5: "vitals.age.child3to5",
  child6to12: "vitals.age.child6to12",
  child13to17: "vitals.age.child13to17",
  adult: "vitals.age.adult",
};

export interface PatientAge {
  /** From the date of birth; missing when only years are on file. */
  days?: number | null;
  years?: number | null;
}

/** Days between a "YYYY-MM-DD" date of birth and today, or null. */
export function ageInDays(dob: string | null | undefined): number | null {
  const born = dob ? Date.parse(`${dob.slice(0, 10)}T00:00:00`) : NaN;
  if (Number.isNaN(born)) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((today.getTime() - born) / 86_400_000));
}

/**
 * Null when the age is not known, because a guessed age would warn about
 * normal readings and stay silent about dangerous ones. A child of "0 years"
 * without a date of birth counts as an infant.
 */
export function vitalAgeGroup({ days, years }: PatientAge): VitalAgeGroup | null {
  if (typeof days === "number" && days <= 28) return "newborn";
  const age = typeof days === "number" ? Math.floor(days / 365.25) : years;
  if (typeof age !== "number" || Number.isNaN(age)) return null;
  if (age < 1) return "infant";
  if (age < 3) return "child1to2";
  if (age < 6) return "child3to5";
  if (age < 13) return "child6to12";
  return age < 18 ? "child13to17" : "adult";
}

/** The usual range as text for each reading that lies outside it. */
export function unusualVitals(
  readings: Partial<Record<RangedVital, string | number | null | undefined>>,
  group: VitalAgeGroup | null,
): Partial<Record<RangedVital, string>> {
  const found: Partial<Record<RangedVital, string>> = {};
  if (!group) return found;
  for (const [vital, [low, high]] of Object.entries(USUAL_VITALS[group]) as [RangedVital, Range][]) {
    const raw = readings[vital];
    if (raw === null || raw === undefined || String(raw).trim() === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value) && (value < low || value > high)) found[vital] = `${low}–${high}`;
  }
  return found;
}
