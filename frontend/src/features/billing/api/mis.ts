/**
 * Billing MIS. Retired from fixtures (P1.1).
 *
 * All three read live rather than from kpi_snapshots, and all three are
 * facility-scoped server-side from the token — no facility is sent.
 *
 * Dates are the FACILITY's business dates (facilities.timezone), not UTC and
 * not the server's. A hospital in a different timezone closing its day at
 * midnight local is the whole reason `service._facility_business_date` exists.
 */
import { api } from "@/lib/api";
import type {
  DailyRevenueResponse,
  PendingInvoicesResponse,
  SchemeBreakdownResponse,
} from "../types";

/** GET /billing/mis/daily-revenue — gross collected, refunded, net, per day. */
export interface MisDateRange {
  date_from?: string;
  date_to?: string;
}

export function getDailyRevenue(range: MisDateRange = {}): Promise<DailyRevenueResponse> {
  const params = new URLSearchParams();
  if (range.date_from) params.set("date_from", range.date_from);
  if (range.date_to) params.set("date_to", range.date_to);
  const qs = params.toString();
  if (qs) return api<DailyRevenueResponse>(`/billing/mis/daily-revenue?${qs}`);
  return api<DailyRevenueResponse>("/billing/mis/daily-revenue");
}

/**
 * GET /billing/mis/pending-invoices — what is owed, with days outstanding.
 *
 * `days_pending` is computed from the facility's business date, so an invoice
 * raised late on the 1st is one day old on the 2nd regardless of UTC offset.
 * With a range, only invoices raised in it; without one, every unpaid invoice.
 */
export function getPendingInvoices(range: MisDateRange = {}): Promise<PendingInvoicesResponse> {
  const params = new URLSearchParams();
  if (range.date_from) params.set("date_from", range.date_from);
  if (range.date_to) params.set("date_to", range.date_to);
  const qs = params.toString();
  if (qs) return api<PendingInvoicesResponse>(`/billing/mis/pending-invoices?${qs}`);
  return api<PendingInvoicesResponse>("/billing/mis/pending-invoices");
}

/** GET /billing/mis/scheme-breakdown — self_pay vs PM-JAY vs other. */
export function getSchemeBreakdown(range: MisDateRange = {}): Promise<SchemeBreakdownResponse> {
  const params = new URLSearchParams();
  if (range.date_from) params.set("date_from", range.date_from);
  if (range.date_to) params.set("date_to", range.date_to);
  const qs = params.toString();
  if (qs) return api<SchemeBreakdownResponse>(`/billing/mis/scheme-breakdown?${qs}`);
  return api<SchemeBreakdownResponse>("/billing/mis/scheme-breakdown");
}
