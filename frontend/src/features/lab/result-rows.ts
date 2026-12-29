import type { ResultRow } from "./components/ResultRowsTable";

function text(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${String(item)}`).join("; ");
  }
  return String(value);
}

const NUMBER = "(\\d+(?:\\.\\d+)?)";
const PLAIN = new RegExp(`^${NUMBER}$`);
const BETWEEN = new RegExp(`^${NUMBER}\\s*(?:-|–|to)\\s*${NUMBER}$`, "i");
const ONE_SIDED = new RegExp(`^(<=|>=|<|>|≤|≥)\\s*${NUMBER}$`);

/**
 * High or low for a plain number beside the plain range the laboratory typed,
 * such as "12 - 16" or "< 200". Anything else ("negative", "1:80", two ranges)
 * is left unmarked. Mirrors backend pathology/result_rows.py.
 */
export function typedFlag(value: string | null, range: string | null): string | null {
  if (!value || !range || !PLAIN.test(value)) return null;
  const number = Number(value);
  const between = BETWEEN.exec(range.trim());
  if (between) {
    const [low, high] = [Number(between[1]), Number(between[2])];
    if (low > high) return null;
    return number < low ? "abnormal_low" : number > high ? "abnormal_high" : null;
  }
  const one = ONE_SIDED.exec(range.trim());
  if (!one) return null;
  const limit = Number(one[2]);
  if (one[1] === "<") return number >= limit ? "abnormal_high" : null;
  if (one[1] === "<=" || one[1] === "≤") return number > limit ? "abnormal_high" : null;
  if (one[1] === ">") return number <= limit ? "abnormal_low" : null;
  return number < limit ? "abnormal_low" : null;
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
      const value = text(entry.value);
      const range = text("reference_range" in entry ? entry.reference_range : null);
      return {
        name,
        value,
        unit: text("unit" in entry ? entry.unit : null),
        reference_range: range,
        flag: typedFlag(value, range),
      };
    });
}

/** One line for a list, whichever way the lab stored it: "Hemoglobin: 6 g/dL · Platelet Count: 200 10^3/uL". */
export function resultLine(data: Record<string, unknown>): string {
  const analytes = data._analytes;
  const evaluated = analytes && typeof analytes === "object" && !Array.isArray(analytes)
    ? (analytes as Record<string, { analyte_name?: unknown; unit?: unknown }>)
    : {};
  return plainResultRows(data)
    .map((row) => {
      const known = evaluated[row.name];
      const unit = row.unit || text(known?.unit);
      return `${text(known?.analyte_name) || row.name}: ${row.value}${unit ? ` ${unit}` : ""}`;
    })
    .join(" · ");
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
