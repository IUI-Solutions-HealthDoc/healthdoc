import type { useLocale } from "@/lib/i18n";
import { humanizeCode } from "@/lib/format-age";

type T = ReturnType<typeof useLocale>["t"];

/** Routes and sites the catalogue uses. A record may hold other text, typed before these were a list. */
export const ROUTES = ["intramuscular", "intradermal", "subcutaneous", "oral", "intranasal"] as const;
export const SITES = [
  "left_upper_arm",
  "right_upper_arm",
  "upper_arm",
  "left_thigh",
  "right_thigh",
  "anterolateral_thigh",
  "oral",
] as const;

export function routeLabel(value: string | null | undefined, t: T): string {
  const known = ROUTES.find((code) => code === value);
  return known ? t(`immunization.route.${known}`) : humanizeCode(value);
}

export function siteLabel(value: string | null | undefined, t: T): string {
  const known = SITES.find((code) => code === value);
  return known ? t(`immunization.site.${known}`) : humanizeCode(value);
}
