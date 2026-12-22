/**
 * Reports MIS types.
 * - kpi_snapshots shape for future GET /reports/kpis?period= (schema; BE stub today)
 * - Billing finance MIS: see @/features/billing types DailyRevenue* / Pending* / Scheme*
 */

export type { KpiChartPoint, KpiSnapshot } from "@/types/kpi";

/** Standard KPI codes produced by backend GET /reports/kpis/catalog & POST /reports/kpis/produce. */
export type CoreKpiCode =
  | "OPD_REGISTRATIONS"
  | "OPD_VISITS"
  | "OPD_AVG_WAIT_MINS"
  | "ED_CENSUS"
  | "ED_LWBS_RATE"
  | "BED_OCCUPANCY_RATE"
  | "LAB_TURNAROUND_HOURS"
  | "REVENUE_COLLECTED";

/** UI / API period presets mapped to ?period= (not a DB enum). */
export type KpiPeriod = "today" | "7d" | "30d" | "custom";

export type KpiListResponse = {
  items: import("@/types/kpi").KpiSnapshot[];
  period_start: string;
  period_end: string;
  no_snapshots: boolean;
};

export type KpiCatalogItem = {
  kpi_code: string;
  name: string;
  category: string;
  unit: string;
  description: string;
  formula: string;
};

export type ReceptionistSummary = {
  facility_id: string;
  report_date: string;
  total_registered: number;
  waiting: number;
  in_consultation: number;
  completed: number;
  cancelled_or_lwbs: number;
  average_wait_minutes: number | null;
};

export type EdCensus = {
  facility_id: string;
  as_of: string;
  total_emergency_today: number;
  active_patients: number;
  lwbs_count: number;
  admitted_to_ipd: number;
  triage_acuity_distribution: Record<string, number>;
};

export type KpiProduceRequest = {
  period_start: string;
  period_end: string;
  kpi_codes?: string[];
  granularity?: "period" | "daily";
};

export type KpiProduceResponse = {
  facility_id: string;
  period_start: string;
  period_end: string;
  snapshots_created: number;
  items: import("@/types/kpi").KpiSnapshot[];
};
