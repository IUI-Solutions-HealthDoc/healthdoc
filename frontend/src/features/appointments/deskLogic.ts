import { newIdempotencyKey } from "@/lib/api";
import { FACILITY_TIME_ZONE, localToday } from "@/lib/dates";
import {
  isValidUhidInput,
  normaliseIndianMobileInput,
  normaliseUhidInput,
} from "@/features/receptionist/patientValidation";
import type { PatientSearchRequest } from "@/features/receptionist/types";
import type { AppointmentCheckInResult, AppointmentStatus } from "./types";

export type PatientQuery =
  | { kind: "mobile"; criteria: PatientSearchRequest }
  | { kind: "identifier"; criteria: PatientSearchRequest }
  | { kind: "invalid" };

/**
 * Route the desk's single search box by what was typed. Trying UHID first and
 * falling back to mobile sent a phone number to the UHID search and a UHID to
 * the mobile search, and a failure of either read as "no patient found".
 */
export function classifyPatientQuery(term: string): PatientQuery {
  const raw = term.trim();
  if (!raw) return { kind: "invalid" };
  const mobile = normaliseIndianMobileInput(raw);
  if (mobile) return { kind: "mobile", criteria: { mobile } };
  if (isValidUhidInput(raw)) return { kind: "identifier", criteria: { uhid: normaliseUhidInput(raw) } };
  return { kind: "invalid" };
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
/** As many minutes as the server allows a start time to be in the past. */
const PAST_START_GRACE_MINUTES = 10;

/** Minutes since midnight at the hospital, whatever the computer's own zone is. */
function facilityMinutes(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: FACILITY_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return part("hour") * 60 + part("minute");
}

/**
 * The next quarter-hour at the hospital for a booking today, 09:00 for a later
 * day. A fixed 09:00 opened the form with "that time has already passed" on
 * every booking after 09:10. Blank when no quarter is left today.
 */
export function defaultStartTime(date: string, now: Date = new Date()): string {
  if (date !== localToday(now)) return "09:00";
  const next = (Math.floor(facilityMinutes(now) / 15) + 1) * 15;
  if (next >= 24 * 60) return "";
  return `${String(Math.floor(next / 60)).padStart(2, "0")}:${String(next % 60).padStart(2, "0")}`;
}

/** True when the time can no longer be booked today. */
export function startTimeHasPassed(date: string, time: string, now: Date = new Date()): boolean {
  if (date !== localToday(now) || !CLOCK.test(time)) return false;
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes < facilityMinutes(now) - PAST_START_GRACE_MINUTES;
}

export function isStartTime(time: string): boolean {
  return CLOCK.test(time);
}

export interface AppointmentActions {
  confirm: boolean;
  checkIn: boolean;
  reschedule: boolean;
  cancel: boolean;
}

/** Mirrors the server's transition table; the server still enforces it. */
export function appointmentActions(status: AppointmentStatus): AppointmentActions {
  const open = status === "booked" || status === "confirmed";
  return {
    confirm: status === "booked",
    checkIn: open,
    reschedule: open,
    cancel: open,
  };
}

const KNOWN_TOKEN_REASONS = new Set([
  "no_open_queue",
  "booked_doctor_queue_not_open",
  "multiple_open_queues",
  "visit_type_not_queued",
  "no_token_at_check_in",
]);

export type CheckInOutcome =
  | { tone: "success"; visit: string; token: string }
  | { tone: "warning"; visit: string; reason: string; known: boolean };

/** A check-in without a token must not be reported as "Token: Issued". */
export function checkInOutcome(result: AppointmentCheckInResult): CheckInOutcome {
  if (result.token_status === "issued" && result.token_display) {
    return { tone: "success", visit: result.visit_number, token: result.token_display };
  }
  const reason = result.token_not_issued_reason ?? "no_token_at_check_in";
  return {
    tone: "warning",
    visit: result.visit_number,
    reason,
    known: KNOWN_TOKEN_REASONS.has(reason),
  };
}

/**
 * One idempotency key per action scope while its payload is unchanged, so a
 * retry after a timeout replays the first write instead of making a second
 * booking. A changed payload is a new write and gets a new key; a confirmed
 * success releases the scope.
 */
export function createRetryKeys() {
  const attempts = new Map<string, { key: string; body: string }>();
  return {
    keyFor(scope: string, payload: unknown): string {
      const body = JSON.stringify(payload);
      const current = attempts.get(scope);
      if (current && current.body === body) return current.key;
      const next = { key: newIdempotencyKey(), body };
      attempts.set(scope, next);
      return next.key;
    },
    settle(scope: string): void {
      attempts.delete(scope);
    },
  };
}
