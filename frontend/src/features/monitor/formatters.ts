/**
 * Shared localization and formatting helpers for Control Room views.
 * Translates structured backend enums, buckets, units, and status reasons so
 * Hindi mode never falls back to raw English strings.
 */
import { ApiError } from "@/lib/api";
import type { MessageKey } from "@/lib/i18n";

import type { MonitorReasonItem } from "./api";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

const wholeFmt = new Intl.NumberFormat("en-IN");
const decimalFmt = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });

/** Format decimal strings like "0.000000" or "16.00" as "0" or "16" (preserving real decimals like "1.5"). */
export function formatStockQuantity(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") return "—";
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return String(raw);
  if (Math.abs(num - Math.round(num)) < 1e-6) {
    return wholeFmt.format(Math.round(num));
  }
  return decimalFmt.format(num);
}

/** Translate structured backend status reasons (or fallback to English reason strings). */
export function formatMonitorReasons(
  reasonItems: MonitorReasonItem[] | undefined,
  fallbackReasons: string[],
  t: Translate,
): string {
  if (reasonItems && reasonItems.length > 0) {
    return reasonItems
      .map((item) => {
        switch (item.code) {
          case "not_reporting":
            return t("monitor.reason.notReporting");
          case "beds_full":
            return t("monitor.reason.bedsFull", { percent: item.percent ?? 0 });
          case "medicines_short": {
            const count = item.count ?? 0;
            return t(
              count === 1 ? "monitor.reason.medicinesShortOne" : "monitor.reason.medicinesShort",
              { count },
            );
          }
          case "no_staff_rostered":
            return t("monitor.reason.noStaffRostered");
          case "critical_machines_down": {
            const count = item.count ?? 0;
            return t(
              count === 1
                ? "monitor.reason.criticalMachinesDownOne"
                : "monitor.reason.criticalMachinesDown",
              { count },
            );
          }
          case "machines_down": {
            const count = item.count ?? 0;
            return t(
              count === 1 ? "monitor.reason.machinesDownOne" : "monitor.reason.machinesDown",
              { count },
            );
          }
          case "patients_waiting_idle_staff":
            return t("monitor.reason.patientsWaitingIdleStaff", {
              waiting: item.waiting ?? 0,
              staff: item.staff ?? 0,
            });
          default:
            return item.code;
        }
      })
      .join("; ");
  }
  return fallbackReasons.join("; ");
}

const SHIFT_KEYS: Record<string, MessageKey> = {
  morning: "roster.shift.morning",
  afternoon: "roster.shift.afternoon",
  evening: "roster.shift.evening",
  night: "roster.shift.night",
};

/** Translate comma-separated shift names ("morning, evening") while preserving order. */
export function formatShiftList(raw: string | null | undefined, t: Translate): string {
  if (!raw) return "—";
  return raw
    .split(",")
    .map((part) => {
      const key = SHIFT_KEYS[part.trim().toLowerCase()];
      return key ? t(key) : part.trim();
    })
    .filter(Boolean)
    .join(", ");
}

const DOSAGE_KEYS: Record<string, MessageKey> = {
  tablet: "monitor.form.tablet",
  capsule: "monitor.form.capsule",
  injection: "monitor.form.injection",
  syrup: "monitor.form.syrup",
  suspension: "monitor.form.suspension",
  drops: "monitor.form.drops",
  ointment: "monitor.form.ointment",
  cream: "monitor.form.cream",
  gel: "monitor.form.gel",
  powder: "monitor.form.powder",
  inhaler: "monitor.form.inhaler",
  consumable: "monitor.form.consumable",
  fluid: "monitor.form.fluid",
  "iv fluid": "monitor.form.iv_fluid",
  iv_fluid: "monitor.form.iv_fluid",
  solution: "monitor.form.solution",
  lotion: "monitor.form.lotion",
  suppository: "monitor.form.suppository",
  patch: "monitor.form.patch",
  spray: "monitor.form.spray",
  sachet: "monitor.form.sachet",
  reagent: "monitor.form.reagent",
  film: "monitor.form.film",
  implant: "monitor.form.implant",
  blood_component: "monitor.form.blood_component",
  "blood component": "monitor.form.blood_component",
  other: "monitor.form.other",
};

export function formatDosageForm(raw: string | null | undefined, t: Translate): string {
  if (!raw) return "—";
  const normalized = raw.trim().toLowerCase();
  const key = DOSAGE_KEYS[normalized] ?? DOSAGE_KEYS[normalized.replaceAll("_", " ")];
  return key ? t(key) : raw.replaceAll("_", " ");
}

const EXPIRY_BUCKET_KEYS: Record<string, MessageKey> = {
  expired: "monitor.bucket.expired",
  "0-30 days": "monitor.bucket.0_30",
  "31-90 days": "monitor.bucket.31_90",
  "91-180 days": "monitor.bucket.91_180",
  "181-365 days": "monitor.bucket.181_365",
  "over a year": "monitor.bucket.overYear",
};

export function formatExpiryBucket(bucket: string, t: Translate): string {
  const key = EXPIRY_BUCKET_KEYS[bucket.trim().toLowerCase()];
  return key ? t(key) : bucket;
}

const WAIT_BUCKET_KEYS: Record<string, MessageKey> = {
  "under 15 min": "monitor.wait.under15",
  "15-30 min": "monitor.wait.15_30",
  "30-45 min": "monitor.wait.30_45",
  "45-60 min": "monitor.wait.45_60",
  "1-2 hours": "monitor.wait.1_2h",
  "over 2 hours": "monitor.wait.over2h",
};

export function formatWaitBucket(bucket: string, t: Translate): string {
  const key = WAIT_BUCKET_KEYS[bucket.trim().toLowerCase()];
  return key ? t(key) : bucket;
}

const STAY_BUCKET_KEYS: Record<string, MessageKey> = {
  "1 day": "monitor.stay.1d",
  "2-3 days": "monitor.stay.2_3d",
  "4-7 days": "monitor.stay.4_7d",
  "8-14 days": "monitor.stay.8_14d",
  "15+ days": "monitor.stay.15plus",
};

export function formatStayBucket(bucket: string, t: Translate): string {
  const key = STAY_BUCKET_KEYS[bucket.trim().toLowerCase()];
  return key ? t(key) : bucket;
}

const DISPENSE_KEYS: Record<string, MessageKey> = {
  dispensed: "monitor.dispense.dispensed",
  partially_dispensed: "monitor.dispense.partially_dispensed",
  not_dispensed: "monitor.dispense.not_dispensed",
};

export function formatDispenseStatus(status: string, t: Translate): string {
  const key = DISPENSE_KEYS[status.trim().toLowerCase()];
  return key ? t(key) : status.replaceAll("_", " ");
}

const EQUIPMENT_STATUS_KEYS: Record<string, MessageKey> = {
  working: "equipment.status.working",
  down: "equipment.status.down",
  maintenance: "equipment.status.maintenance",
  retired: "equipment.status.retired",
};

export function formatEquipmentStatus(status: string, t: Translate): string {
  const key = EQUIPMENT_STATUS_KEYS[status.trim().toLowerCase()];
  return key ? t(key) : status.replaceAll("_", " ");
}

const EQUIPMENT_CATEGORY_KEYS: Record<string, MessageKey> = {
  imaging: "equipment.category.imaging",
  laboratory: "equipment.category.laboratory",
  life_support: "equipment.category.life_support",
  monitoring: "equipment.category.monitoring",
  surgical: "equipment.category.surgical",
  sterilisation: "equipment.category.sterilisation",
  power: "equipment.category.power",
  cold_chain: "equipment.category.cold_chain",
  other: "equipment.category.other",
};

export function formatEquipmentCategory(category: string, t: Translate): string {
  const key = EQUIPMENT_CATEGORY_KEYS[category.trim().toLowerCase()];
  return key ? t(key) : category.replaceAll("_", " ");
}

const TASK_KEYS: Record<string, MessageKey> = {
  bed_turnover: "monitor.svc.task.bed_turnover",
  routine_clean: "monitor.svc.task.routine_clean",
  deep_clean: "monitor.svc.task.deep_clean",
  terminal_clean: "monitor.svc.task.terminal_clean",
  linen_change: "monitor.svc.task.linen_change",
  spill: "monitor.svc.task.spill",
  waste: "monitor.svc.task.waste",
  other: "monitor.svc.task.other",
};

export function formatHousekeepingTask(task: string, t: Translate): string {
  const key = TASK_KEYS[task.trim().toLowerCase()];
  return key ? t(key) : task.replaceAll("_", " ");
}

const SVC_STATUS_KEYS: Record<string, MessageKey> = {
  pending: "monitor.svc.status.pending",
  in_progress: "monitor.svc.status.in_progress",
  done: "monitor.svc.status.done",
};

export function formatServiceStatus(status: string, t: Translate): string {
  const key = SVC_STATUS_KEYS[status.trim().toLowerCase()];
  return key ? t(key) : status.replaceAll("_", " ");
}

const LAUNDRY_KEYS: Record<string, MessageKey> = {
  collected: "monitor.svc.laundry.collected",
  washing: "monitor.svc.laundry.washing",
  ironing: "monitor.svc.laundry.ironing",
  ready: "monitor.svc.laundry.ready",
  returned: "monitor.svc.laundry.returned",
};

export function formatLaundryStatus(status: string, t: Translate): string {
  const key = LAUNDRY_KEYS[status.trim().toLowerCase()];
  return key ? t(key) : status.replaceAll("_", " ");
}

const DIET_KEYS: Record<string, MessageKey> = {
  normal: "monitor.svc.diet.normal",
  soft: "monitor.svc.diet.soft",
  liquid: "monitor.svc.diet.liquid",
  clear_liquid: "monitor.svc.diet.clear_liquid",
  semi_solid: "monitor.svc.diet.semi_solid",
  diabetic: "monitor.svc.diet.diabetic",
  low_salt: "monitor.svc.diet.low_salt",
  low_fat: "monitor.svc.diet.low_fat",
  renal: "monitor.svc.diet.renal",
  npo: "monitor.svc.diet.npo",
  high_protein: "monitor.svc.diet.high_protein",
  pediatric: "monitor.svc.diet.pediatric",
  maternity: "monitor.svc.diet.maternity",
  tube_feed: "monitor.svc.diet.tube_feed",
  other: "monitor.svc.diet.other",
};

export function formatDietType(diet: string, t: Translate): string {
  const key = DIET_KEYS[diet.trim().toLowerCase()];
  return key ? t(key) : diet.replaceAll("_", " ");
}

/** Format wait durations cleanly: "42 min", "3h 20m", or "20d 15h" instead of "29747 min". */
export function formatWaitDuration(minutes: number | null | undefined, t: Translate): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "—";
  const rounded = Math.max(0, Math.round(minutes));
  if (rounded < 60) {
    return t("monitor.unitMin", { n: rounded });
  }
  if (rounded < 1440) {
    const h = Math.floor(rounded / 60);
    const m = rounded % 60;
    return m > 0 ? t("monitor.unitHoursMin", { h, m }) : t("monitor.unitHours", { n: h });
  }
  const d = Math.floor(rounded / 1440);
  const h = Math.floor((rounded % 1440) / 60);
  return h > 0 ? t("monitor.unitDaysHours", { d, h }) : t("monitor.unitDays", { d });
}

/** Extract machine-readable domain error code from ApiError payload. */
export function apiErrorCodeOf(reason: unknown): string | undefined {
  if (!(reason instanceof ApiError)) return undefined;
  const payload = reason.payload;
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.code === "string") return obj.code;
  if (obj.detail && typeof obj.detail === "object") {
    const d = obj.detail as Record<string, unknown>;
    if (typeof d.code === "string") return d.code;
  }
  return undefined;
}

/** Translate monitor API errors (422/403 codes) into localized user-facing copy. */
export function formatMonitorError(reason: unknown, fallback: string, t: Translate): string {
  const code = apiErrorCodeOf(reason);
  if (code === "facility_required") return t("monitor.err.facilityRequired");
  if (code === "range_too_long") return t("monitor.err.rangeTooLong");
  if (code === "day_out_of_range") return t("monitor.err.dayOutOfRange");
  if (code === "monitor_scope_missing") return t("monitor.err.scopeMissing");
  if (code === "bad_range") {
    const msg = reason instanceof ApiError ? reason.message.toLowerCase() : "";
    if (msg.includes("today") || msg.includes("earlier")) return t("monitor.err.badRangeFuture");
    return t("monitor.err.badRangeOrder");
  }
  return reason instanceof ApiError ? reason.message : fallback;
}
