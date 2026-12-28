import type { Role } from "@/config/roles";
import type { MessageKey } from "@/lib/i18n";

/** What each realm role is called on screen. One list, so the top bar, the
 *  sidebar and the profile page cannot name the same role differently. */
export const ROLE_LABEL_KEYS: Record<Role, MessageKey> = {
  receptionist: "role.receptionist",
  doctor: "role.doctor",
  nurse: "role.nurse",
  lab_tech: "role.lab_tech",
  radiology_tech: "role.radiology_tech",
  pharmacist: "role.pharmacist",
  emergency: "role.emergency",
  supervisor: "role.supervisor",
  billing: "role.billing",
  admin: "role.admin",
  hod: "role.hod",
  auditor: "role.auditor",
  patient: "role.patient",
  superadmin: "role.superadmin",
  monitor: "role.monitor",
};

/** The label of a role name from the server; a name this app does not know is shown as sent. */
export function roleLabel(t: (key: MessageKey) => string, role: string): string {
  const key = ROLE_LABEL_KEYS[role as Role] as MessageKey | undefined;
  return key ? t(key) : role.replaceAll("_", " ");
}
