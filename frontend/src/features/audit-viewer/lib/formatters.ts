import { FACILITY_TIME_ZONE } from "@/lib/dates";

type Locale = "en" | "hi";

function inFacilityTime(iso: string, locale: Locale, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale === "hi" ? "hi-IN" : "en-IN", {
    ...options,
    timeZone: FACILITY_TIME_ZONE,
  })
    .format(new Date(iso))
    .replaceAll("॰", "");
}

export function formatDateTime(iso: string | null | undefined, locale: Locale = "en"): string {
  return iso ? inFacilityTime(iso, locale, { dateStyle: "medium", timeStyle: "short" }) : "—";
}

export function formatTime(iso: string, locale: Locale = "en"): string {
  return inFacilityTime(iso, locale, { timeStyle: "short" });
}

/** "26 Dec 2026 · Friday", the heading over a day's entries. */
export function formatDay(iso: string, locale: Locale = "en"): string {
  return `${inFacilityTime(iso, locale, { dateStyle: "medium" })} · ${inFacilityTime(iso, locale, { weekday: "long" })}`;
}

/** "ot_schedules" as "ot schedules": the stored code, without the underscores. */
export function resourceLabel(resourceType: string): string {
  return resourceType.replaceAll("_", " ");
}

export function truncateHash(hash: string | null | undefined, head = 10, tail = 8): string {
  if (!hash) return "—";
  if (hash.length <= head + tail + 1) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

export function formatJson(value: unknown): string {
  if (value == null) return "null";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function auditRowKey(id: string, created_at: string): string {
  return `${id}::${created_at}`;
}
