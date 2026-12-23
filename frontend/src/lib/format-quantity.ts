/**
 * String-safe decimal quantity formatter for pharmacy & inventory displays.
 *
 * PostgreSQL NUMERIC(12,2) values arrive as decimal strings ("36.00", "7.50",
 * "-40.00"). Parsing through `Number()` risks float precision loss, while
 * rendering verbatim leaves trailing ".00" on whole tablet/vial counts.
 * This trims redundant trailing decimal zeros purely on the string form.
 */
export function formatQuantity(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const raw = String(value).trim();
  if (!raw) return "—";
  const match = raw.match(/^([+-]?\d+)(?:\.(\d+))?$/);
  if (!match) return raw;
  const intPart = match[1];
  const fracPart = match[2];
  if (!fracPart) return intPart;
  const trimmedFrac = fracPart.replace(/0+$/, "");
  return trimmedFrac ? `${intPart}.${trimmedFrac}` : intPart;
}

/**
 * Exact 2-decimal subtraction for displaying outstanding quantities
 * (e.g. ordered "100.00" - received "0" -> "100") without float drift.
 */
export function formatQuantityDiff(
  a: string | number | null | undefined,
  b: string | number | null | undefined,
): string {
  const numA = Number(a);
  const numB = Number(b);
  if (!Number.isFinite(numA) || !Number.isFinite(numB)) return "—";
  const scaled = Math.round((numA - numB) * 100);
  const sign = scaled < 0 ? "-" : "";
  const abs = Math.abs(scaled);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return formatQuantity(`${sign}${whole}.${frac}`);
}
