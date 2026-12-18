// FACILITY_ID re-exported MOCK_FACILITY_ID. Reports are facility-scoped
// server-side from the token — the browser never sends one. Removed (P1.1).
import type { ModuleCode } from "@/features/admin/types";
import type { CoreKpiCode, KpiPeriod } from "./types";
import { translate } from "@/lib/i18n";


/** Same facility as admin / billing mock seed. */

/**
 * Standard KPI codes produced by backend `KPI_CATALOG` (`app/reports/service.py`).
 * Tile order for MIS dashboard.
 */
export const CORE_KPI_CODES: readonly CoreKpiCode[] = [
  "OPD_REGISTRATIONS",
  "OPD_VISITS",
  "OPD_AVG_WAIT_MINS",
  "ED_CENSUS",
  "ED_LWBS_RATE",
  "BED_OCCUPANCY_RATE",
  "LAB_TURNAROUND_HOURS",
  "REVENUE_COLLECTED",
] as const;

/**
 * Optional ModuleCode required to show a KPI tile.
 */
export const KPI_MODULE_GATES: Partial<Record<CoreKpiCode, ModuleCode>> = {
  LAB_TURNAROUND_HOURS: "lab",
};

export const PERIOD_OPTIONS: readonly {
  value: KpiPeriod;
  label: string;
}[] = [
  { value: "today", get label() { return translate("common.today"); } },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "custom", get label() { return translate("reports.kpi.period.custom"); } },
] as const;

/** Chart series colors (Meridian-aligned, not schema). */
export const KPI_SERIES_COLORS: Record<CoreKpiCode, string> = {
  OPD_REGISTRATIONS: "#001f54",
  OPD_VISITS: "#0f766e",
  OPD_AVG_WAIT_MINS: "#1d4ed8",
  ED_CENSUS: "#b45309",
  ED_LWBS_RATE: "#dc2626",
  BED_OCCUPANCY_RATE: "#7c3aed",
  LAB_TURNAROUND_HOURS: "#0369a1",
  REVENUE_COLLECTED: "#15803d",
};
