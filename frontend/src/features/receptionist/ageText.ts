import { formatDate } from "@/lib/dates";
import type { SupportedLocale, useLocale } from "@/lib/i18n";

type Translate = ReturnType<typeof useLocale>["t"];

/** " · 36 y (DOB: 14 Feb 1990)", after the patient's sex; empty when neither is known. */
export function ageAndBirth(
  t: Translate,
  locale: SupportedLocale,
  person: { age_years?: number | null; dob?: string | null },
): string {
  const age = person.age_years === null || person.age_years === undefined
    ? "" : ` · ${t("patient.ageShort", { years: person.age_years })}`;
  return `${age}${person.dob ? ` (${t("patient.dobShown", { date: formatDate(person.dob, locale) })})` : ""}`;
}
