/**
 * Maintenance logs. Gated admin / lab_tech / radiology_tech — the people who
 * operate the machines record their service, not a central administrator.
 */
import { api, newIdempotencyKey } from "@/lib/api";

import type { CreateMaintenanceLogInput, MaintenanceLog, MaintenanceLogPage } from "./types";

export async function listMaintenanceLogs(
  machineId?: string,
  page = 1,
  pageSize = 20,
): Promise<MaintenanceLogPage> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (machineId) params.set("machine_id", machineId);
  return api<MaintenanceLogPage>(`/maintenance/logs?${params.toString()}`);
}

export function createMaintenanceLog(
  input: CreateMaintenanceLogInput,
): Promise<MaintenanceLog> {
  return api<MaintenanceLog>("/maintenance/logs", {
    method: "POST",
    body: JSON.stringify(input),
    idempotencyKey: newIdempotencyKey(),
  });
}
