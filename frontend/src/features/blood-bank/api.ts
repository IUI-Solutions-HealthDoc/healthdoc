import { api } from "@/lib/api";
import type {
  BloodComponentSplitRequest,
  BloodCrossmatch,
  BloodCrossmatchCreate,
  BloodDonor,
  BloodDonorCreate,
  BloodDonorUpdate,
  BloodIssueRequest,
  BloodReactionRequest,
  BloodUnit,
  BloodUnitCreate,
  BloodUnitUpdate,
} from "./types";

export function fetchBloodDonors(params: {
  blood_group?: string;
  is_eligible?: boolean;
} = {}): Promise<BloodDonor[]> {
  const q = new URLSearchParams();
  if (params.blood_group) q.set("blood_group", params.blood_group);
  if (params.is_eligible !== undefined) q.set("is_eligible", String(params.is_eligible));
  const qs = q.toString();
  if (qs) return api<BloodDonor[]>(`/blood-bank/donors?${qs}`);
  return api<BloodDonor[]>("/blood-bank/donors");
}

export function registerBloodDonor(payload: BloodDonorCreate, idempotencyKey: string): Promise<BloodDonor> {
  return api<BloodDonor>("/blood-bank/donors", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function updateBloodDonor(donorId: string, payload: BloodDonorUpdate): Promise<BloodDonor> {
  return api<BloodDonor>(`/blood-bank/donors/${donorId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function fetchBloodUnits(params: {
  status?: string;
  blood_group?: string;
  screening_status?: string;
} = {}): Promise<BloodUnit[]> {
  const q = new URLSearchParams();
  if (params.status) q.set("status", params.status);
  if (params.blood_group) q.set("blood_group", params.blood_group);
  if (params.screening_status) q.set("screening_status", params.screening_status);
  const qs = q.toString();
  if (qs) return api<BloodUnit[]>(`/blood-bank/units?${qs}`);
  return api<BloodUnit[]>("/blood-bank/units");
}

export function createBloodUnit(payload: BloodUnitCreate, idempotencyKey: string): Promise<BloodUnit> {
  return api<BloodUnit>("/blood-bank/units", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function updateBloodUnit(unitId: string, payload: BloodUnitUpdate): Promise<BloodUnit> {
  return api<BloodUnit>(`/blood-bank/units/${unitId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function splitBloodUnitComponents(
  unitId: string,
  payload: BloodComponentSplitRequest,
  idempotencyKey: string,
): Promise<BloodUnit[]> {
  return api<BloodUnit[]>(`/blood-bank/units/${unitId}/components`, {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function fetchBloodCrossmatches(params: {
  patient_id?: string;
  unit_id?: string;
  pending_issue_only?: boolean;
} = {}): Promise<BloodCrossmatch[]> {
  const q = new URLSearchParams();
  if (params.patient_id) q.set("patient_id", params.patient_id);
  if (params.unit_id) q.set("unit_id", params.unit_id);
  if (params.pending_issue_only) q.set("pending_issue_only", "true");
  const qs = q.toString();
  if (qs) return api<BloodCrossmatch[]>(`/blood-bank/crossmatches?${qs}`);
  return api<BloodCrossmatch[]>("/blood-bank/crossmatches");
}

export function crossmatchBlood(payload: BloodCrossmatchCreate, idempotencyKey: string): Promise<BloodCrossmatch> {
  return api<BloodCrossmatch>("/blood-bank/crossmatch", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function issueBloodUnit(payload: BloodIssueRequest, idempotencyKey: string): Promise<BloodCrossmatch> {
  return api<BloodCrossmatch>("/blood-bank/issue", {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}

export function recordTransfusionReaction(
  crossmatchId: string,
  payload: BloodReactionRequest,
  idempotencyKey: string,
): Promise<BloodCrossmatch> {
  return api<BloodCrossmatch>(`/blood-bank/crossmatches/${crossmatchId}/reaction`, {
    method: "POST",
    idempotencyKey,
    body: JSON.stringify(payload),
  });
}
