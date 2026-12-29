/**
 * The facility's calendar date as YYYY-MM-DD.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC date, which in India is
 * still yesterday until 05:30 — an early desk would book, list and check in
 * against the wrong day. The backend decides "today" in the facility's zone,
 * so the browser must agree with it rather than with UTC.
 */
export const FACILITY_TIME_ZONE = "Asia/Kolkata";

export function localToday(now: Date = new Date(), timeZone: string = FACILITY_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/**
 * "Now" as a datetime-local value (browser time, minute precision). Admitted
 * At and Discharged At started blank, so every admission needed the time typed
 * in by hand (QA 16 Oct 2026).
 */
export function localDateTimeNow(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** The date part of a value; of a timestamp with its zone, the hospital's date. */
function calendarDay(value: string): string {
  if (/T.*(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    const moment = new Date(value);
    if (!Number.isNaN(moment.getTime())) return localToday(moment);
  }
  return value.slice(0, 10);
}

/**
 * A calendar date ("2026-10-18", or the date part of a timestamp) as
 * "18 Oct 2026". Screens printed the raw ISO value beside forms that take
 * dd-mm-yyyy (QA 16-17 Oct 2026). A date has no time zone, so it is not
 * converted. A timestamp that names its zone gives the hospital's date: cut
 * from UTC, a patient admitted at 00:15 was shown as admitted the day before.
 */
export function formatDate(
  value: string | null | undefined,
  locale: "en" | "hi" = "en",
): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(calendarDay(value));
  if (!match) return value;
  const [, y, m, d] = match;
  const months =
    locale === "hi"
      ? ["जन", "फ़र", "मार्च", "अप्रै", "मई", "जून", "जुला", "अग", "सित", "अक्तू", "नवं", "दिस"]
      : ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(d)} ${months[Number(m) - 1] ?? m} ${y}`;
}

/**
 * Two calendar dates as one range: "28 Sep – 26 Dec 2026". The year is said
 * once when both ends share it; a single day is just that day.
 */
export function formatDateRange(start: string, end: string, locale: "en" | "hi" = "en"): string {
  const to = formatDate(end, locale);
  if (calendarDay(start) === calendarDay(end)) return to;
  const from = formatDate(start, locale);
  const sameYear = calendarDay(start).slice(0, 4) === calendarDay(end).slice(0, 4);
  return `${sameYear ? from.replace(/ \d{4}$/, "") : from} – ${to}`;
}

/**
 * Which day of the stay today is, counting the day of admission as day 1, as
 * a ward round does. By the facility's calendar, so a patient admitted at
 * 23:00 is on day 2 an hour later.
 */
export function dayOfStay(admittedAt: string, now: Date = new Date()): number {
  const day = (instant: Date) => Date.parse(`${localToday(instant)}T00:00:00Z`);
  return Math.max(1, Math.round((day(now) - day(new Date(admittedAt))) / 86_400_000) + 1);
}
