/**
 * DPDP governance reads and writes.
 *
 * Role gates differ per operation and the screen follows them rather than
 * showing everything and letting the server refuse:
 *
 *   appoint / deactivate a DPO      admin
 *   read the DPO and its history    admin, auditor
 *   raise a grievance               admin, auditor, receptionist
 *   read / transition a grievance   admin, auditor
 *   read consent managers           admin, auditor
 *   change consent managers         platform superadmin (/platform/consent-managers)
 *
 * Receptionist can RAISE a grievance but not read the queue — front desk is
 * where a patient complains, and the register is the DPO's to work.
 */
import { api, newIdempotencyKey } from "@/lib/api";

import type {
  AppointDpoInput,
  ConsentManager,
  Dpo,
  DpoCandidate,
  Grievance,
  GrievanceStatus,
  GrievanceTransitionInput,
  RaiseGrievanceInput,
} from "./types";

/* ---------------------------------------------------------------- the DPO */

/** The sitting DPO, or null when the facility has never appointed one. */
export function getActiveDpo(): Promise<Dpo | null> {
  return api<Dpo | null>("/dpdp/dpo");
}

/** Every appointment, current and past. Succession is a matter of record. */
export function listDpoHistory(): Promise<Dpo[]> {
  return api<Dpo[]>("/dpdp/dpo/history");
}

export function appointDpo(input: AppointDpoInput): Promise<Dpo> {
  return api<Dpo>("/dpdp/dpo", {
    method: "POST",
    body: JSON.stringify(input),
    idempotencyKey: newIdempotencyKey(),
  });
}

export function listDpoCandidates(): Promise<DpoCandidate[]> {
  return api<DpoCandidate[]>("/dpdp/dpo/candidates");
}

/**
 * Stand a DPO down.
 *
 * Deactivation, not deletion: who held the role and when is exactly what an
 * assessor asks about, and a facility with no active DPO is a state that should
 * be visible rather than one that looks like it never had one.
 */
export function deactivateDpo(dpoId: string): Promise<Dpo> {
  return api<Dpo>(`/dpdp/dpo/${dpoId}/deactivate`, {
    method: "POST",
    body: JSON.stringify({}),
    idempotencyKey: newIdempotencyKey(),
  });
}

/* ------------------------------------------------------------ grievances */

export async function listGrievances(status?: GrievanceStatus): Promise<Grievance[]> {
  const params = new URLSearchParams({ page: "1", page_size: "50" });
  if (status) params.set("status", status);
  const response = await api<{ items: Grievance[] }>(
    `/dpdp/grievances?${params.toString()}`,
  );
  return response.items;
}

/** The caller keeps the key: sending the same form again must not file it twice. */
export function raiseGrievance(input: RaiseGrievanceInput, idempotencyKey: string): Promise<Grievance> {
  return api<Grievance>("/dpdp/grievances", {
    method: "POST",
    body: JSON.stringify(input),
    idempotencyKey,
  });
}

/**
 * Move a grievance along: under_review, resolved, escalated_dpb, closed.
 *
 * `escalated_dpb` is escalation to the Data Protection Board — a regulator, not
 * an internal queue. The form asks for a reason on that transition specifically,
 * because "why was this escalated" is the first question anyone will have.
 */
export function transitionGrievance(
  grievanceId: string,
  input: GrievanceTransitionInput,
): Promise<Grievance> {
  return api<Grievance>(`/dpdp/grievances/${grievanceId}/transition`, {
    method: "POST",
    body: JSON.stringify(input),
    idempotencyKey: newIdempotencyKey(),
  });
}

/* ------------------------------------------------------ consent managers */

export async function listConsentManagers(): Promise<ConsentManager[]> {
  // The backend response_model is list[ConsentManagerOut], not a paginated
  // object. Treating it as {items} returned undefined and the page crashed on
  // managers.length even though the request itself was a clean 200.
  return api<ConsentManager[]>("/dpdp/consent-managers");
}
