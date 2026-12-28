import { api } from "@/lib/api";

import type {
  DispenseInput,
  DispenseItemResult,
  DispenseResult,
  ExpiryTrackerResponse,
  MedicineSearchResponse,
  DecidedSubstitutionResponse,
  PendingSubstitutionResponse,
  PrescriptionDetail,
  PrescriptionDispenseHistory,
  PrescriptionQueueResponse,
  ReorderAlertsResponse,
  PharmacyReturn,
  PharmacyReturnListResponse,
  PharmacyReturnCreateInput,
  ReturnWard,
  WardIssuedItem,
  PatientDispensedItemListResponse,
} from "./types";

export function listPrescriptionQueue(params: {
  status?: string;
  q?: string;
  page?: number;
  page_size?: number;
} = {}): Promise<PrescriptionQueueResponse> {
  const query = new URLSearchParams({
    page: String(params.page ?? 1),
    page_size: String(params.page_size ?? 20),
    ...(params.status ? { status: params.status } : {}),
    ...(params.q?.trim() ? { q: params.q.trim() } : {}),
  });
  return api<PrescriptionQueueResponse>(`/pharmacy/queue?${query}`);
}

export function getPrescriptionDispenses(
  prescriptionId: string,
): Promise<PrescriptionDispenseHistory> {
  return api<PrescriptionDispenseHistory>(
    `/pharmacy/prescriptions/${prescriptionId}/dispenses`,
  );
}

export function searchMedicines(term: string): Promise<MedicineSearchResponse> {
  return api<MedicineSearchResponse>(
    `/pharmacy/medicines/search?q=${encodeURIComponent(term)}`,
  );
}

export function getPrescription(prescriptionId: string): Promise<PrescriptionDetail> {
  return api<PrescriptionDetail>(`/orders/prescriptions/${prescriptionId}`);
}

export function createDispense(
  payload: DispenseInput,
  idempotencyKey: string,
): Promise<DispenseResult> {
  return api<DispenseResult>("/pharmacy/dispenses", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function listPendingSubstitutions(): Promise<PendingSubstitutionResponse> {
  return api<PendingSubstitutionResponse>("/pharmacy/substitutions/pending");
}

export function listDecidedSubstitutions(limit: number, offset: number): Promise<DecidedSubstitutionResponse> {
  return api<DecidedSubstitutionResponse>(`/pharmacy/substitutions/decided?limit=${limit}&offset=${offset}`);
}

export function decideSubstitution(
  itemId: string,
  approved: boolean,
  rejectionReason?: string,
): Promise<DispenseItemResult> {
  return api<DispenseItemResult>(`/pharmacy/dispenses/items/${itemId}/approve`, {
    method: "POST",
    idempotencyKey: null,
    body: JSON.stringify({
      approved,
      ...(approved ? {} : { rejection_reason: rejectionReason }),
    }),
  });
}

export function expiryTracker(thresholdDays = 90): Promise<ExpiryTrackerResponse> {
  // 90 by default so the screen can bucket 30/60/90 from one request rather
  // than three — the server filters, the client groups.
  return api<ExpiryTrackerResponse>(
    `/pharmacy/expiry-tracker?threshold_days=${thresholdDays}`,
  );
}

export function listReorderAlerts(): Promise<ReorderAlertsResponse> {
  return api<ReorderAlertsResponse>("/pharmacy/inventory/reorder-alerts");
}

export function listPharmacyReturns(params: {
  disposition?: string;
  patient_id?: string;
} = {}): Promise<PharmacyReturnListResponse> {
  const query = new URLSearchParams();
  if (params.disposition && params.disposition !== "all") query.set("disposition", params.disposition);
  if (params.patient_id) query.set("patient_id", params.patient_id);
  const qStr = query.toString();
  return api<PharmacyReturnListResponse>(`/pharmacy/returns?${qStr}`);
}

export function listReturnWards(): Promise<ReturnWard[]> {
  return api<ReturnWard[]>("/pharmacy/return-wards");
}

export function listWardIssuedItems(wardId: string): Promise<{ items: WardIssuedItem[] }> {
  return api<{ items: WardIssuedItem[] }>(`/pharmacy/wards/${wardId}/issued-items`);
}

export function createPharmacyReturn(
  payload: PharmacyReturnCreateInput,
  idempotencyKey: string,
): Promise<PharmacyReturn> {
  return api<PharmacyReturn>("/pharmacy/returns", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function listPatientDispensedItems(
  patientId: string,
): Promise<PatientDispensedItemListResponse> {
  return api<PatientDispensedItemListResponse>(
    `/pharmacy/patients/${patientId}/dispensed-items`,
  );
}

