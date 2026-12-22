/**
 * Human-readable localized duration formatting for SLA alerts, laundry overdue
 * badges, and turnaround indicators (replaces raw "4161 min" or "104h").
 */

export function formatDurationMinutes(totalMinutes: number, locale: "en" | "hi" = "en"): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalMinutes) ? totalMinutes : 0));
  if (safe < 60) {
    return locale === "hi" ? `${safe} मिनट` : `${safe} min`;
  }
  const totalHours = Math.floor(safe / 60);
  const mins = safe % 60;
  if (totalHours < 24) {
    if (locale === "hi") {
      return mins > 0 ? `${totalHours} घंटे ${mins} मिनट` : `${totalHours} घंटे`;
    }
    return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (locale === "hi") {
    return hours > 0 ? `${days} दिन ${hours} घंटे` : `${days} दिन`;
  }
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function formatDurationHours(totalHours: number, locale: "en" | "hi" = "en"): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalHours) ? totalHours : 0));
  if (safe < 24) {
    return locale === "hi" ? `${safe} घंटे` : `${safe}h`;
  }
  const days = Math.floor(safe / 24);
  const hours = safe % 24;
  if (locale === "hi") {
    return hours > 0 ? `${days} दिन ${hours} घंटे` : `${days} दिन`;
  }
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}
