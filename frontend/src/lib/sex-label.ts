import type { MessageKey } from "@/lib/i18n";

const SEX_KEYS: Record<string, MessageKey> = {
  male: "common.sexMale",
  female: "common.sexFemale",
  other: "common.sexOther",
  unknown: "common.sexUnknown",
};

/**
 * One rendering of a stored sex code for every patient display. The exact-
 * match card capitalised it with CSS while the result table printed the raw
 * "male" beneath it (QA, 15 Dec 2026), and Hindi got neither.
 */
export function sexLabel(t: (key: MessageKey) => string, value: string | null | undefined): string {
  if (!value) return "—";
  const key = SEX_KEYS[value.toLowerCase()];
  return key ? t(key) : value;
}
