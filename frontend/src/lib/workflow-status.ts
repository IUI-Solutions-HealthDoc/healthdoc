import type { MessageKey } from "@/lib/i18n";

const KNOWN = new Set([
  "registered", "in_consultation", "completed", "closed", "lwbs", "cancelled",
  "waiting", "called", "in_service", "skipped", "no_show", "recalled", "transferred",
]);

/**
 * Visit and queue-token statuses as words, not wire values: the desk saw
 * "in_consultation" and "in_service" in its stale-visit review (QA 15 Dec
 * 2026). An unknown value is shown with spaces rather than hidden.
 */
export function workflowStatusLabel(
  t: (key: MessageKey) => string,
  value: string | null | undefined,
): string {
  if (!value) return "—";
  return KNOWN.has(value) ? t(`workflowStatus.${value}` as MessageKey) : value.replaceAll("_", " ");
}
