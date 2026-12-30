import type { MetricCardProps } from "@/components/ui/MetricCard";
import type { KpiChartPoint, KpiSnapshot } from "@/types/kpi";
import { translate } from "@/lib/i18n";

/**
 * Display labels and units matching backend `KPI_CATALOG` (`app/reports/service.py`).
 * Legacy lowercase aliases are retained only for rendering pre-existing snapshots.
 */
const KPI_DISPLAY: Record<string, { label: string; unit?: string }> = {
  OPD_REGISTRATIONS: { get label() { return translate("reports.kpi.code.opdRegistrations"); } },
  OPD_VISITS: { get label() { return translate("reports.kpi.code.opdVisits"); } },
  OPD_AVG_WAIT_MINS: { get label() { return translate("common.msg.avgOpdWait"); }, unit: "min" },
  ED_CENSUS: { get label() { return translate("reports.kpi.code.edCensus"); } },
  ED_LWBS_RATE: { get label() { return translate("reports.kpi.code.edLwbsRate"); }, unit: "%" },
  BED_OCCUPANCY_RATE: { get label() { return translate("reports.kpi.code.bedOccupancyRate"); }, unit: "%" },
  LAB_TURNAROUND_HOURS: { get label() { return translate("reports.kpi.code.labTurnaroundHours"); }, unit: "hrs" },
  REVENUE_COLLECTED: { get label() { return translate("reports.kpi.code.revenueCollected"); } },
  avg_opd_wait_minutes: { get label() { return translate("common.msg.avgOpdWait"); }, unit: "min" },
  sharp_injury_count: { get label() { return translate("common.msg.sharpInjuries"); } },
};

/** Which way a KPI should move. Shorter waits and fewer walk-outs are the good ones. */
const KPI_GOOD_DIRECTION: Record<string, "up" | "down"> = {
  OPD_REGISTRATIONS: "up",
  OPD_VISITS: "up",
  REVENUE_COLLECTED: "up",
  OPD_AVG_WAIT_MINS: "down",
  ED_LWBS_RATE: "down",
  LAB_TURNAROUND_HOURS: "down",
};

export function kpiGoodDirection(kpi_code: string): "up" | "down" | "none" {
  return KPI_GOOD_DIRECTION[kpi_code] ?? "none";
}

export function kpiLabel(kpi_code: string): string {
  return KPI_DISPLAY[kpi_code]?.label ?? kpi_code;
}

export function kpiUnit(kpi_code: string): string | undefined {
  return KPI_DISPLAY[kpi_code]?.unit;
}

/** Map a kpi_snapshots row to MetricCard presentation props. */
export function kpiSnapshotToMetricCardProps(
  snapshot: KpiSnapshot,
): Pick<MetricCardProps, "label" | "value" | "unit"> {
  return {
    label: kpiLabel(snapshot.kpi_code),
    value: formatKpiValue(snapshot.value, snapshot.kpi_code),
    unit: kpiUnit(snapshot.kpi_code),
  };
}

/** Collapse snapshot rows (same kpi_code) into chart points by period_start. */
export function kpiSnapshotsToChartPoints(rows: KpiSnapshot[]): KpiChartPoint[] {
  return [...rows]
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
    .map((r) => ({ period_start: r.period_start, value: Number(r.value) }));
}

/**
 * A KPI figure as people read it: 137, 0, 37.3 or 12,500, and money as ₹12,500.
 * The stored value has four decimals and a numerator can have twenty.
 */
export function formatKpiValue(value: string | number, kpi_code?: string): string {
  if (kpi_code === "REVENUE_COLLECTED") {
    return new Intl.NumberFormat("en-IN", {
      style: "currency", currency: "INR", minimumFractionDigits: 0, maximumFractionDigits: 2,
    }).format(Number(value));
  }
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 }).format(Number(value));
}
