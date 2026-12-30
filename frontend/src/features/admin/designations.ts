import type { RealmRole } from "./types";

/**
 * Titles offered for a login, by the roles chosen. Suggestions only: a
 * hospital's own title can still be typed, and what is stored is the text.
 * "Consultant", "Pathologist" and "Lab Supervisor" also carry rights: see
 * backend/app/users/standing.py.
 */
const TITLES: Partial<Record<RealmRole, readonly string[]>> = {
  doctor: ["Senior Consultant", "Consultant", "Medical Officer", "Senior Resident", "Junior Resident", "Pathologist"],
  hod: ["Head of Department"],
  nurse: ["Nursing Superintendent", "Senior Nursing Officer", "Nursing Officer", "Staff Nurse", "ANM"],
  receptionist: ["Registration Clerk", "Receptionist"],
  lab_tech: ["Pathologist", "Lab Supervisor", "Senior Lab Technician", "Lab Technician", "Lab Assistant"],
  radiology_tech: ["Senior Radiographer", "Radiographer", "X-ray Technician"],
  pharmacist: ["Chief Pharmacist", "Pharmacist", "Pharmacy Assistant"],
  emergency: ["Emergency Medical Officer", "Emergency Nurse", "Triage Nurse"],
  supervisor: ["Hospital Manager", "Ward Services Supervisor"],
  billing: ["Accountant", "Billing Clerk", "Cashier"],
  admin: ["Medical Superintendent", "Hospital Administrator", "IT Administrator"],
  auditor: ["Internal Auditor", "External Auditor"],
};

export function designationsFor(roles: readonly RealmRole[]): string[] {
  const chosen = roles.length > 0 ? roles : (Object.keys(TITLES) as RealmRole[]);
  return [...new Set(chosen.flatMap((role) => TITLES[role] ?? []))];
}
