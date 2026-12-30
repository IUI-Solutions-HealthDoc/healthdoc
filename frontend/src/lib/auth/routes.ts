import type { Role } from "@/config/roles";
import { ROLES } from "@/config/roles";

/**
 * Where each role lands after signing in.
 *
 * Every route here must exist under src/app — the previous map sent
 * receptionists to "/dashboard", which is not a route in this application, so
 * a correct login ended on a 404.
 *
 * Typed as a total Record<Role, string>: adding a realm role without deciding
 * where that person starts is a compile error, not a silent redirect to
 * somebody else's workspace.
 */
const DEFAULT_ROUTES: Record<Role, string> = {
  [ROLES.RECEPTIONIST]: "/receptionist/registration",
  [ROLES.DOCTOR]: "/doctor/dashboard",
  [ROLES.NURSE]: "/nurse/ward-dashboard",
  [ROLES.LAB_TECH]: "/lab",
  [ROLES.RADIOLOGY_TECH]: "/radiology",
  [ROLES.PHARMACIST]: "/pharmacy/prescription-queue",
  [ROLES.EMERGENCY]: "/emergency",
  [ROLES.SUPERVISOR]: "/supervisor/merges",
  [ROLES.BILLING]: "/billing",
  [ROLES.ADMIN]: "/admin",
  [ROLES.HOD]: "/hod",
  [ROLES.AUDITOR]: "/audit-viewer",
  [ROLES.PATIENT]: "/patient-portal",
  [ROLES.SUPERADMIN]: "/superadmin",
  [ROLES.MONITOR]: "/monitor",
};

/**
 * Client navigation guard. This is UX containment, not authorization: the API
 * still verifies the JWT and roles on every request. Keeping this map beside
 * the landing routes makes it impossible for the sidebar and guard to invent
 * different role policies.
 */
const ROUTE_PREFIXES: Record<Role, readonly string[]> = {
  // Billing removed: raising and settling invoices is the billing desk's
  // job, not a side effect of registering a patient. The registration
  // invoice is still created server-side by create_visit.
  [ROLES.RECEPTIONIST]: ["/receptionist", "/consent"],
  [ROLES.DOCTOR]: ["/doctor", "/consent", "/ipd", "/lab", "/radiology", "/ot", "/programs", "/immunization", "/blood-bank", "/forms", "/equipment", "/mch", "/kitchen", "/inventory"],
  // /inventory shows doctors and nurses only the indents: they ask the store
  // for stock, as the server and the design allow.
  [ROLES.NURSE]: ["/nurse", "/ipd", "/consent", "/ot", "/programs", "/immunization", "/forms", "/equipment", "/mch", "/kitchen", "/laundry", "/housekeeping", "/inventory"],
  [ROLES.LAB_TECH]: ["/lab", "/blood-bank", "/admin/maintenance", "/equipment"],
  [ROLES.RADIOLOGY_TECH]: ["/radiology", "/admin/maintenance", "/equipment"],
  [ROLES.PHARMACIST]: ["/pharmacy", "/inventory"],
  [ROLES.EMERGENCY]: ["/emergency"],
  // The existing /emergency page registers a new THID and its POST endpoint
  // intentionally excludes supervisors. Their maker-checker promotion APIs
  // need a separate records-authority screen (#221) at /supervisor/merges.
  [ROLES.SUPERVISOR]: ["/supervisor", "/reports", "/ot", "/programs", "/equipment", "/admin/maintenance", "/kitchen", "/laundry", "/housekeeping"],
  //: The billing desk. /reports carries the finance MIS panel it needs.
  [ROLES.BILLING]: ["/billing", "/reports"],
  // The backend accepts admin on some HOD reads for operational support, but
  // that does not make a department-operating dashboard part of the admin UI.
  // The incident register is the exception: an incident tied to no ward or
  // department has no HOD, so only the admin can review it.
  // /inventory is there because a purchase order, a receipt, an adjustment and a
  // store request each need a second person: with one pharmacist, or one head
  // of department, only the admin is left to be it.
  [ROLES.ADMIN]: ["/admin", "/hod/incidents", "/pharmacy/stock-qr", "/inventory", "/billing", "/reports", "/audit-viewer", "/ot", "/programs", "/immunization", "/blood-bank", "/forms", "/equipment", "/kitchen", "/laundry", "/housekeeping"],
  // /inventory is NOT decoration here. Indent approval is gated
  // `require_roles("hod", "admin")` and the approve/reject buttons live on
  // Inventory -> Indents. Without this prefix a department head could not
  // reach the decision that is theirs.
  [ROLES.HOD]: ["/hod", "/queue-display", "/inventory", "/equipment", "/admin/maintenance", "/kitchen", "/laundry", "/housekeeping"],
  [ROLES.AUDITOR]: ["/audit-viewer", "/reports", "/admin/data-protection", "/admin/integration"],
  [ROLES.PATIENT]: ["/patient-portal"],
  [ROLES.SUPERADMIN]: ["/superadmin"],
  [ROLES.MONITOR]: ["/monitor"],
};

/**
 * Paths served without a session, listed once so the edge middleware and the
 * client layout cannot disagree about them.
 *
 * `/queue-display` is the OPD waiting-room wall screen. It has no login by
 * design — the backend's SSE endpoint is unauthenticated for the same reason,
 * and its payload carries only token, doctor name and room, never a patient
 * identifier. Requiring a session here would mean a shared credential taped to
 * a TV in a public corridor, which is worse than no credential at all.
 *
 * `/availability` is the public bed and blood page: counts for facilities that
 * opted in, no patient or staff data, read from the 15-minute capture.
 *
 * `/pharmacy-stock` is what the QR code at a pharmacy counter opens: medicine
 * names and quantities for a facility that opted in, nothing about patients.
 */
const PUBLIC_PREFIXES: readonly string[] = ["/login", "/queue-display", "/availability", "/pharmacy-stock"];

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * `null` means the token carried no role we have a workspace for. Send them to
 * the root rather than into a workspace they cannot use — see
 * mapKeycloakRolesToAppRole for why guessing is worse than admitting it.
 */
export function getDefaultRouteForRole(role: Role | null): string {
  return role ? DEFAULT_ROUTES[role] : "/";
}

export function canRoleAccessPath(role: Role | null, pathname: string): boolean {
  if (!role) return false;
  if (pathname === "/" || pathname === "/profile") return true;
  if (isPublicPath(pathname)) return true;
  // Defensive: the middleware reads the role from a cookie, which is not
  // typed at runtime. An unrecognised value must deny, not throw on an
  // undefined prefix list.
  return (ROUTE_PREFIXES[role] ?? []).some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Route check for a person who holds several workspace roles.
 *
 * The app picks ONE primary role for the landing page, but an account can be
 * both doctor and head of department. Checking only the primary role sent
 * /doctor back to /hod and hid the doctor's own OPD queue (QA Dec 2026).
 * Access is the union of what each held role may open.
 */
export function canRolesAccessPath(roles: readonly (Role | null)[], pathname: string): boolean {
  return roles.some((role) => canRoleAccessPath(role, pathname));
}
