import type { ResultRow } from "./components/ResultRowsTable";

function text(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${String(item)}`).join("; ");
  }
  return String(value);
}

/**
 * The rows of a result that was typed parameter by parameter, not evaluated
 * against the analyte catalogue. Mirrors backend pathology/result_rows.py.
 */
export function plainResultRows(data: Record<string, unknown>): ResultRow[] {
  return Object.entries(data)
    .filter(([name]) => !name.startsWith("_"))
    .map(([name, raw]) => {
      const entry = raw && typeof raw === "object" && "value" in raw
        ? (raw as { value: unknown; unit?: unknown; reference_range?: unknown })
        : { value: raw };
      return {
        name,
        value: text(entry.value),
        unit: text("unit" in entry ? entry.unit : null),
        reference_range: text("reference_range" in entry ? entry.reference_range : null),
        flag: null,
      };
    });
}

export interface TypedRow {
  name: string;
  value: string;
  unit: string;
  range: string;
}

export type TypedRowsProblem = "none" | "incomplete" | "duplicate" | "reserved";

/**
 * What the bench typed, as `result_data`. A plain number is stored as a number;
 * unit and range are stored only when they were given.
 */
export function typedRowsToResult(rows: TypedRow[]): { data: Record<string, unknown> } | { problem: TypedRowsProblem } {
  const filled = rows.filter((row) => [row.name, row.value, row.unit, row.range].some((cell) => cell.trim()));
  if (filled.length === 0) return { problem: "none" };
  const data: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const row of filled) {
    const name = row.name.trim();
    const raw = row.value.trim();
    if (!name || !raw) return { problem: "incomplete" };
    if (name.startsWith("_")) return { problem: "reserved" };
    if (seen.has(name.toLowerCase())) return { problem: "duplicate" };
    seen.add(name.toLowerCase());
    // "0.50" and "007" keep what was typed; only a number that prints back the
    // same is stored as one.
    const value = String(Number(raw)) === raw ? Number(raw) : raw;
    const unit = row.unit.trim();
    const range = row.range.trim();
    data[name] = unit || range
      ? { value, ...(unit ? { unit } : {}), ...(range ? { reference_range: range } : {}) }
      : value;
  }
  return { data };
}
