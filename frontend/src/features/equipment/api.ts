/**
 * Equipment register. Mutations carry an Idempotency-Key: a status change
 * retried on a flaky ward connection must record one event, not two.
 */
import { api } from "@/lib/api";

export const EQUIPMENT_CATEGORIES = [
  "imaging", "laboratory", "life_support", "monitoring", "surgical", "sterilisation", "power", "cold_chain", "other",
] as const;
export type EquipmentCategory = (typeof EQUIPMENT_CATEGORIES)[number];
export type EquipmentStatus = "working" | "down" | "maintenance" | "retired";

export interface EquipmentItem {
  id: string;
  name: string;
  category: EquipmentCategory;
  location: string | null;
  asset_tag: string | null;
  is_critical: boolean;
  /** Owning department; limits which HOD sees it. Null = facility-wide. */
  department_id?: string | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  vendor_name?: string | null;
  amc_expiry_date?: string | null;
  pm_interval_days?: number | null;
  next_pm_due_at?: string | null;
  next_calibration_due_at?: string | null;
  pm_overdue?: boolean;
  calibration_overdue?: boolean;
  status: EquipmentStatus;
  status_since: string;
  status_reason: string | null;
  last_service_at?: string | null;
  last_service_type?: string | null;
}

export interface EquipmentEvent {
  from_status: EquipmentStatus | null;
  to_status: EquipmentStatus;
  reason: string | null;
  changed_by: string;
  changed_at: string;
}

export function listEquipment(): Promise<EquipmentItem[]> {
  return api<EquipmentItem[]>("/equipment");
}

export function registerEquipment(
  payload: {
    name: string;
    category: EquipmentCategory;
    location: string | null;
    asset_tag: string | null;
    is_critical: boolean;
    department_id: string | null;
    serial_number?: string | null;
    manufacturer?: string | null;
    vendor_name?: string | null;
    amc_expiry_date?: string | null;
    pm_interval_days?: number | null;
    next_pm_due_at?: string | null;
    next_calibration_due_at?: string | null;
  },
  idempotencyKey: string,
): Promise<EquipmentItem> {
  return api<EquipmentItem>("/equipment", { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}

export function changeEquipmentStatus(
  id: string,
  payload: { status: EquipmentStatus; reason: string | null },
  idempotencyKey: string,
): Promise<EquipmentItem> {
  return api<EquipmentItem>(`/equipment/${id}/status`, { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}

/** Admin only. Idempotent by value, like a ward's department. */
export function setEquipmentDepartment(id: string, departmentId: string | null): Promise<EquipmentItem> {
  return api<EquipmentItem>(`/equipment/${id}/department`, {
    method: "PATCH",
    body: JSON.stringify({ department_id: departmentId }),
  });
}

export function equipmentHistory(id: string): Promise<EquipmentEvent[]> {
  return api<EquipmentEvent[]>(`/equipment/${id}/history`);
}
