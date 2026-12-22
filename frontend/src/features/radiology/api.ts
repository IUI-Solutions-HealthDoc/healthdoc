/**
 * Radiology. Every call here is facility-scoped server-side; none sends one.
 *
 * The workflow is placed -> scheduled -> scanned -> reporting -> released, and
 * each transition has exactly one endpoint. `schedule` was missing entirely
 * until this screen was built: items are created `placed`, scan-complete
 * refuses anything not `scheduled`, and nothing set that status — so no scan
 * could ever be completed. See app/radiology/router.py:schedule_scan.
 */
import { api } from "@/lib/api";

import type {
  RadiologyAttachment,
  RadiologyAttachmentList,
  RadiologyOrderItem,
  RadiologyOrderItemList,
  RadiologyReport,
  RadiologyReportHistory,
} from "./types";

/** The department worklist. Facility-scoped; status narrows it server-side. */
/** How many scans are in each stage: one count-only read per stage. */
export async function radiologyStageCounts(statuses: string[]): Promise<Record<string, number>> {
  const totals = await Promise.all(statuses.map(async (status) => {
    const params = new URLSearchParams({ page: "1", page_size: "1", status });
    const page = await api<RadiologyOrderItemList>(`/radiology/order-items?${params.toString()}`);
    return [status, page.total] as const;
  }));
  return Object.fromEntries(totals);
}

export function listRadiologyWork(
  params: { status?: string; page?: number; pageSize?: number } = {},
): Promise<RadiologyOrderItemList> {
  const search = new URLSearchParams({
    page: String(params.page ?? 1),
    page_size: String(params.pageSize ?? 20),
  });
  if (params.status && params.status !== "all") search.set("status", params.status);
  return api<RadiologyOrderItemList>(`/radiology/order-items?${search.toString()}`, {
    cache: "no-store",
  });
}

/**
 * Book a scan onto a machine and a slot.
 *
 * Only from `placed` — re-scheduling is refused, because it has to say what
 * happened to the original slot and that is a different operation.
 */
export function scheduleScan(
  itemId: string,
  scheduledAt: string,
  machineId: string,
): Promise<RadiologyOrderItem> {
  return api<RadiologyOrderItem>(`/radiology/order-items/${itemId}/schedule`, {
    method: "PUT",
    body: JSON.stringify({ scheduled_at: scheduledAt, machine_id: machineId }),
  });
}

/** Move a scheduled scan; the server records both slots and the reason. */
export function rescheduleScan(
  itemId: string,
  scheduledAt: string,
  machineId: string,
  reason: string,
): Promise<RadiologyOrderItem> {
  return api<RadiologyOrderItem>(`/radiology/order-items/${itemId}/reschedule`, {
    method: "PUT",
    body: JSON.stringify({ scheduled_at: scheduledAt, machine_id: machineId, reason }),
  });
}

/** Cancel an unperformed scan. Completed/reporting scans cannot be cancelled. */
export function cancelScan(itemId: string, reason: string): Promise<RadiologyOrderItem> {
  return api<RadiologyOrderItem>(`/radiology/order-items/${itemId}/cancel`, {
    method: "PUT",
    body: JSON.stringify({ reason }),
  });
}

/**
 * Mark the scan performed. `completed_at` defaults to now server-side.
 *
 * This is what starts the turnaround clock: `tat_minutes` on a signed report is
 * measured from here, so a tech marking a batch complete at end of shift
 * understates every TAT in it.
 */
export interface ScanCompletionDetails {
  pacs_study_uid?: string | null;
  contrast_used?: boolean;
  radiation_dose?: string | null;
}

export function markScanComplete(
  itemId: string,
  details: ScanCompletionDetails = {},
): Promise<RadiologyOrderItem> {
  return api<RadiologyOrderItem>(`/radiology/order-items/${itemId}/scan-complete`, {
    method: "PUT",
    body: JSON.stringify({
      ...(details.pacs_study_uid?.trim() ? { pacs_study_uid: details.pacs_study_uid.trim() } : {}),
      ...(typeof details.contrast_used === "boolean" ? { contrast_used: details.contrast_used } : {}),
      ...(details.radiation_dose?.trim() ? { radiation_dose: details.radiation_dose.trim() } : {}),
    }),
  });
}

export function updateScanPacsMetadata(
  itemId: string,
  details: ScanCompletionDetails,
): Promise<RadiologyOrderItem> {
  return api<RadiologyOrderItem>(`/radiology/order-items/${itemId}/pacs`, {
    method: "PATCH",
    body: JSON.stringify({
      pacs_study_uid: details.pacs_study_uid?.trim() || "",
      ...(typeof details.contrast_used === "boolean" ? { contrast_used: details.contrast_used } : {}),
      ...(details.radiation_dose !== undefined ? { radiation_dose: details.radiation_dose?.trim() || "" } : {}),
    }),
  });
}

/** Every version of the report, newest first. Empty until one is drafted. */
export function getRadiologyReports(itemId: string): Promise<RadiologyReportHistory> {
  return api<RadiologyReportHistory>(`/radiology/order-items/${itemId}/reports`);
}

/** Draft a preliminary report. Moves the item to `reporting`. */
export function draftRadiologyReport(
  itemId: string,
  findings: string,
  impression: string,
  pacsStudyUid?: string,
  isCritical = false,
): Promise<RadiologyReport> {
  return api<RadiologyReport>(`/radiology/order-items/${itemId}/reports`, {
    method: "POST",
    idempotencyKey: null,
    body: JSON.stringify({
      findings,
      impression,
      pacs_study_uid: pacsStudyUid?.trim() || null,
      is_critical: isCritical,
    }),
  });
}

export function signOffRadiologyReport(
  itemId: string,
  findings?: string,
  impression?: string,
  isCritical?: boolean,
): Promise<RadiologyReport> {
  return api<RadiologyReport>(`/radiology/order-items/${itemId}/reports/sign-off`, {
    method: "PUT",
    body: JSON.stringify({
      findings: findings?.trim() || null,
      impression: impression?.trim() || null,
      ...(typeof isCritical === "boolean" ? { is_critical: isCritical } : {}),
    }),
  });
}

export function amendRadiologyReport(
  itemId: string,
  amendmentReason: string,
  findings?: string,
  impression?: string,
  isCritical?: boolean,
): Promise<RadiologyReport> {
  return api<RadiologyReport>(`/radiology/order-items/${itemId}/reports/amend`, {
    method: "PUT",
    body: JSON.stringify({
      amendment_reason: amendmentReason.trim(),
      findings: findings?.trim() || null,
      impression: impression?.trim() || null,
      ...(typeof isCritical === "boolean" ? { is_critical: isCritical } : {}),
    }),
  });
}

/** FHIR DiagnosticReport bundle for the current signed report on this item. */
export function getRadiologyFhirBundle(itemId: string): Promise<Record<string, unknown>> {
  return api<Record<string, unknown>>(`/radiology/order-items/${itemId}/fhir-bundle`);
}

export function listOrderAttachments(orderId: string): Promise<RadiologyAttachmentList> {
  return api<RadiologyAttachmentList>(`/radiology/orders/${orderId}/attachments`);
}

export function listOrderItemAttachments(itemId: string): Promise<RadiologyAttachmentList> {
  return api<RadiologyAttachmentList>(`/radiology/order-items/${itemId}/attachments`);
}

export function uploadOrderAttachment(
  orderId: string,
  file: File,
  orderItemId?: string,
): Promise<RadiologyAttachment> {
  const formData = new FormData();
  formData.append("file", file);
  const search = new URLSearchParams();
  if (orderItemId) search.set("radiology_order_item_id", orderItemId);
  const q = search.toString();
  return api<RadiologyAttachment>(`/radiology/orders/${orderId}/attachments?${q}`, {
    method: "POST",
    idempotencyKey: null,
    body: formData,
  });
}
