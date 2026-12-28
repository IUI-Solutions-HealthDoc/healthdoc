/** Which hospitals the board shows, in what order, and which of their numbers are the problem. */
import type { MonitorBoard, MonitorFacilityRow, MonitorStatus } from "./api";

export type HospitalSort = "problems" | "name" | "waiting" | "beds" | "stock";

export interface HospitalFilter {
  status: MonitorStatus | "all";
  query: string;
  block: string;
  sort: HospitalSort;
}

const STATUS_ORDER: Record<MonitorStatus, number> = { red: 0, amber: 1, grey: 2, green: 3 };

/** Highest first; a hospital that sent no figure goes last, not to the bottom as zero. */
function highest(read: (row: MonitorFacilityRow) => number | null) {
  return (a: MonitorFacilityRow, b: MonitorFacilityRow) => (read(b) ?? -1) - (read(a) ?? -1);
}

const COMPARE: Record<HospitalSort, (a: MonitorFacilityRow, b: MonitorFacilityRow) => number> = {
  problems: (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status],
  name: () => 0,
  waiting: highest((row) => row.queue_waiting),
  beds: highest((row) => row.bed_occupancy_percent),
  stock: highest((row) => row.stock_below_reorder),
};

export function selectHospitals(
  rows: MonitorFacilityRow[],
  filter: HospitalFilter,
  nameOf: (row: MonitorFacilityRow) => string,
): MonitorFacilityRow[] {
  const needle = filter.query.trim().toLowerCase();
  return rows
    .filter(
      (row) =>
        (filter.status === "all" || row.status === filter.status) &&
        (!filter.block || row.block?.trim() === filter.block) &&
        // Both names: an officer on the Hindi screen may still type in English.
        (!needle || [row.name, row.name_hi ?? "", row.code].some((text) => text.toLowerCase().includes(needle))),
    )
    .sort((a, b) => COMPARE[filter.sort](a, b) || nameOf(a).localeCompare(nameOf(b)));
}

export type ProblemCell = "waiting" | "beds" | "stock" | "expiring" | "staff" | "machines";

/**
 * The numbers to show in red: those that make a hospital red or amber under
 * the rules printed below the table, and batches about to expire. A number
 * with no such rule (lab pending, for one) stays plain rather than being
 * called a problem by a limit nobody set.
 */
export function problemCells(
  row: MonitorFacilityRow,
  thresholds: Pick<MonitorBoard["thresholds"], "bed_amber_percent">,
): Set<ProblemCell> {
  const reasons = new Set((row.reason_items ?? []).map((item) => item.code));
  const found = new Set<ProblemCell>();
  if (reasons.has("patients_waiting_idle_staff")) found.add("waiting");
  if ((row.bed_occupancy_percent ?? 0) >= thresholds.bed_amber_percent) found.add("beds");
  if (row.stock_below_reorder) found.add("stock");
  if (row.batches_expiring_30d) found.add("expiring");
  if (reasons.has("no_staff_rostered")) found.add("staff");
  if (row.equipment_down) found.add("machines");
  return found;
}
