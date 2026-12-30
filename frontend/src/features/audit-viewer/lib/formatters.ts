import { FACILITY_TIME_ZONE } from "@/lib/dates";
import { translate, type MessageKey } from "@/lib/i18n";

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

/** Stored names that don't read as words once the underscores are gone. */
const RESOURCE_NAMES: Record<string, MessageKey> = {
  auth: "audit.resource.auth",
  mch_pregnancies: "audit.resource.mch_pregnancies",
  mch_anc_visits: "audit.resource.mch_anc_visits",
  mch_deliveries: "audit.resource.mch_deliveries",
  mch_newborns: "audit.resource.mch_newborns",
  ot_schedules: "audit.resource.ot_schedules",
  ot_records: "audit.resource.ot_records",
  grn: "audit.resource.grn",
  adjustments: "audit.resource.adjustments",
  charge_master: "audit.resource.charge_master",
  linen_ward_pars: "audit.resource.linen_ward_pars",
  monitor_activity: "audit.resource.monitor_activity",
  monitor_patient_records: "audit.resource.monitor_patient_records",
};

const ABBREVIATIONS = new Set(["abdm", "abha", "hfr", "hi", "hip", "hiu"]);

/** "mch_anc_visits" as "Antenatal visits", and "lab_orders" as "Lab orders". */
export function resourceLabel(resourceType: string): string {
  const name = RESOURCE_NAMES[resourceType];
  if (name) return translate(name);
  const words = resourceType
    .split("_")
    .map((word) => (ABBREVIATIONS.has(word) ? word.toUpperCase() : word))
    .join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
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
