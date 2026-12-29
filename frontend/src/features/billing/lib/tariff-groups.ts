import type { ChargeMaster } from "../types";

export type TariffState = "current" | "upcoming" | "ended" | "retired";

export interface TariffGroup {
  key: string;
  /** What someone needs to see: today's price and any that is still to start. */
  shown: ChargeMaster[];
  /** Ended and retired versions, kept for the record. */
  past: ChargeMaster[];
}

/** Where one version stands on a given day. End dates are inclusive. */
export function tariffState(row: ChargeMaster, today: string): TariffState {
  if (!row.is_active) return "retired";
  if (row.effective_from > today) return "upcoming";
  return row.effective_to && row.effective_to < today ? "ended" : "current";
}

/**
 * One entry per code and scheme. A price change is a new row, so a tariff that
 * was revised and then retired stood in the list as two tariffs (QA 29 Dec).
 * A code with nothing in force still shows its latest version.
 */
export function groupTariffs(rows: ChargeMaster[], today: string): TariffGroup[] {
  const groups = new Map<string, ChargeMaster[]>();
  for (const row of rows) {
    const key = `${row.charge_code}\u0000${row.scheme_code ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups].map(([key, versions]) => {
    const newest = [...versions].sort((a, b) => b.effective_from.localeCompare(a.effective_from));
    const live = newest.filter((row) => ["current", "upcoming"].includes(tariffState(row, today)));
    const shown = live.length > 0 ? live : newest.slice(0, 1);
    return { key, shown, past: newest.filter((row) => !shown.includes(row)) };
  });
}
