/** Laundry batches. Mutations carry an Idempotency-Key. */
import { api } from "@/lib/api";

export const LINEN_ITEM_TYPES = [
  "bed_sheet", "draw_sheet", "pillow_cover", "blanket", "patient_gown", "towel", "curtain", "ot_linen", "other",
] as const;
export type LinenItemType = (typeof LINEN_ITEM_TYPES)[number];
export type BatchStatus = "collected" | "washing" | "ready" | "returned";
export const NEXT_STATUS: Partial<Record<BatchStatus, BatchStatus>> = { collected: "washing", washing: "ready", ready: "returned" };

export interface LinenLine {
  item_type: LinenItemType;
  quantity: number;
  returned_quantity: number | null;
  condemned_quantity: number;
  missing_quantity: number | null;
}

export interface LinenBatch {
  id: string;
  ward_id: string | null;
  ward_name: string | null;
  bed_number: string | null;
  source: string | null;
  is_infected: boolean;
  status: BatchStatus;
  notes: string | null;
  vendor_name?: string | null;
  challan_number?: string | null;
  is_overdue?: boolean;
  hours_in_laundry?: number | null;
  collected_at: string;
  returned_at: string | null;
  items: LinenLine[];
}

export interface BatchEvent {
  from_status: BatchStatus | null;
  to_status: BatchStatus;
  notes: string | null;
  changed_by: string;
  changed_at: string;
}

export interface ItemSummary {
  item_type: LinenItemType;
  collected?: number;
  in_wash: number;
  ready?: number;
  returned: number;
  condemned: number;
  missing: number;
}

export interface WardSummary {
  ward_id: string | null;
  ward_name: string;
  open_batches: number;
  overdue_batches: number;
  collected?: number;
  in_wash: number;
  ready?: number;
  returned: number;
  condemned: number;
  missing: number;
  by_item_type: ItemSummary[];
}

export interface LaundrySummary {
  total_open_batches: number;
  overdue_batches: number;
  total_collected?: number;
  total_in_wash: number;
  total_ready?: number;
  total_returned: number;
  total_condemned: number;
  total_missing: number;
  by_item_type: ItemSummary[];
  by_ward: WardSummary[];
}

export function listBatches(openOnly: boolean): Promise<LinenBatch[]> {
  return api<LinenBatch[]>(openOnly ? "/laundry/batches?open_only=true" : "/laundry/batches?status=returned");
}

export function getBatchHistory(id: string): Promise<BatchEvent[]> {
  return api<BatchEvent[]>(`/laundry/batches/${id}/history`);
}

export function getLaundrySummary(wardId?: string | null): Promise<LaundrySummary> {
  if (wardId) {
    return api<LaundrySummary>(`/laundry/summary?ward_id=${encodeURIComponent(wardId)}`);
  }
  return api<LaundrySummary>("/laundry/summary");
}

export function collectLinen(
  payload: {
    ward_id: string | null;
    source: string | null;
    is_infected: boolean;
    notes: string | null;
    vendor_name?: string | null;
    challan_number?: string | null;
    items: { item_type: LinenItemType; quantity: number }[];
  },
  idempotencyKey: string,
): Promise<LinenBatch> {
  return api<LinenBatch>("/laundry/batches", { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}

export function advanceBatch(
  id: string,
  payload: { status: BatchStatus; notes?: string | null; counts?: { item_type: LinenItemType; returned: number; condemned: number }[] },
  idempotencyKey: string,
): Promise<LinenBatch> {
  return api<LinenBatch>(`/laundry/batches/${id}/status`, { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}

export interface WardStock {
  ward_id: string;
  ward_name: string;
  items: {
    item_type: LinenItemType;
    /** null when no level is set. */
    par_quantity: number | null;
    set_at: string | null;
    at_laundry: number;
    lost: number;
    in_ward: number | null;
  }[];
}

export function getWardStock(wardId: string): Promise<WardStock> {
  return api<WardStock>(`/laundry/wards/${wardId}/stock`);
}

export function saveWardLevels(
  wardId: string,
  levels: { item_type: LinenItemType; par_quantity: number }[],
  idempotencyKey: string,
): Promise<WardStock> {
  return api<WardStock>(`/laundry/wards/${wardId}/stock`, {
    method: "POST", idempotencyKey, body: JSON.stringify({ levels }),
  });
}
