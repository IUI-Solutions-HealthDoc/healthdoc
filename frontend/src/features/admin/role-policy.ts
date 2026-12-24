import type { RealmRole } from "./types";

/**
 * Which staff roles one login may not hold together. The server decides
 * (backend/app/users/role_policy.py, which also gives the reasons); the forms
 * use this copy to explain a conflict before it is submitted. A backend test
 * fails when the two tables differ.
 *
 * Each pair is listed once. `auditor` goes with no other role, so it is not here.
 */
export const ROLE_CONFLICTS: Partial<Record<RealmRole, readonly RealmRole[]>> = {
  admin: ["supervisor", "hod", "doctor", "nurse", "pharmacist", "lab_tech", "radiology_tech", "emergency"],
  supervisor: ["hod"],
};

export function rolesConflict(a: RealmRole, b: RealmRole): boolean {
  if (a === b) return false;
  if (a === "auditor" || b === "auditor") return true;
  return Boolean(ROLE_CONFLICTS[a]?.includes(b) || ROLE_CONFLICTS[b]?.includes(a));
}

/** The chosen roles that keep `role` from being added. */
export function blockedBy(role: RealmRole, chosen: readonly RealmRole[]): RealmRole[] {
  return chosen.filter((other) => rolesConflict(role, other));
}

/** Only an HOD is tied to one department; admin, supervisor and auditor cover the facility. */
export function needsDepartment(roles: readonly RealmRole[]): boolean {
  return roles.includes("hod");
}
