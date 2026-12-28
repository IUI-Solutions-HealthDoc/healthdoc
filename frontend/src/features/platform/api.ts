import { api } from "@/lib/api";

export type PlatformFacility = {
  id: string;
  code: string;
  name: string;
  name_hi?: string | null;
  state_code: string;
  district: string | null;
  block?: string | null;
  facility_type: string | null;
  hfr_facility_id: string | null;
  ownership: "government" | "private" | null;
  timezone: string;
  is_active: boolean;
  /** Listed on the public /availability page. */
  publish_availability?: boolean;
  publish_pharmacy_stock?: boolean;
  /** True once at least one active admin/staff account exists for the facility. */
  has_admin?: boolean;
  /** True once initial departments/setup have been created or copied. */
  has_setup?: boolean;
};

export type PlatformFacilityCounts = {
  all: number;
  active: number;
  needs_setup: number;
  inactive: number;
};

export type PlatformFacilityList = {
  items: PlatformFacility[];
  total: number;
  page: number;
  page_size: number;
  counts?: PlatformFacilityCounts | null;
};

export type PlatformStateOption = {
  code: string;
  name: string;
  active: boolean;
  districts: string[];
};

export type PlatformLocations = {
  active_states: string[];
  states: PlatformStateOption[];
};

export function getPlatformLocations(): Promise<PlatformLocations> {
  return api<PlatformLocations>("/platform/locations");
}

export type PlatformFacilityStatusFilter = "all" | "active" | "inactive" | "needs_setup";

export type ListPlatformFacilitiesParams = {
  search?: string;
  stateCode?: string;
  status?: PlatformFacilityStatusFilter;
  page?: number;
  pageSize?: number;
};

export function listPlatformFacilities(
  searchOrParams: string | ListPlatformFacilitiesParams = "",
): Promise<PlatformFacilityList> {
  const opts: ListPlatformFacilitiesParams =
    typeof searchOrParams === "string" ? { search: searchOrParams } : searchOrParams;
  const params = new URLSearchParams({
    page: String(opts.page ?? 1),
    page_size: String(opts.pageSize ?? 100),
  });
  if (opts.search?.trim()) params.set("search", opts.search.trim());
  if (opts.stateCode?.trim()) params.set("state_code", opts.stateCode.trim().toUpperCase());
  if (opts.status && opts.status !== "all") params.set("status", opts.status);
  return api<PlatformFacilityList>(`/platform/facilities?${params.toString()}`);
}

export type PlatformFacilityCreate = {
  code: string;
  name: string;
  name_hi?: string | null;
  state_code: string;
  timezone?: string;
  district?: string | null;
  block?: string | null;
  facility_type?: string | null;
  ownership?: "government" | "private" | null;
  hfr_facility_id?: string | null;
};

export function createPlatformFacility(body: PlatformFacilityCreate): Promise<PlatformFacility> {
  // A repeat is refused by the unique code, so no Idempotency-Key is needed.
  return api<PlatformFacility>("/platform/facilities", { method: "POST", body: JSON.stringify(body), idempotencyKey: null });
}

export type PlatformFacilityUpdate = {
  name?: string;
  name_hi?: string | null;
  district?: string | null;
  block?: string | null;
  facility_type?: string | null;
  ownership?: "government" | "private" | null;
  hfr_facility_id?: string | null;
  is_active?: boolean;
  publish_availability?: boolean;
  publish_pharmacy_stock?: boolean;
};

export function updatePlatformFacility(
  id: string,
  body: PlatformFacilityUpdate,
): Promise<PlatformFacility> {
  return api<PlatformFacility>(`/platform/facilities/${id}`, { method: "PATCH", body: JSON.stringify(body) });
}

export type PlatformFacilityAdmin = {
  id: string;
  username: string;
  full_name: string;
  email: string | null;
  is_active: boolean;
  created_at: string;
};

export function listPlatformFacilityAdmins(id: string): Promise<PlatformFacilityAdmin[]> {
  return api<PlatformFacilityAdmin[]>(`/platform/facilities/${id}/admins`);
}

export function createPlatformFacilityAdmin(
  id: string, body: { username: string; full_name: string; email?: string | null; temporary_password: string },
): Promise<{ id: string; username: string }> {
  return api(`/platform/facilities/${id}/admins`, { method: "POST", body: JSON.stringify(body), idempotencyKey: null });
}

export type CopiedSetup = {
  departments: number; rooms: number; wards: number; stock_locations: number; tariff_rows: number;
};

export function copyPlatformFacilitySetup(id: string, sourceFacilityId: string): Promise<CopiedSetup> {
  return api<CopiedSetup>(`/platform/facilities/${id}/copy-setup`, {
    method: "POST", body: JSON.stringify({ source_facility_id: sourceFacilityId }), idempotencyKey: null,
  });
}

/** One granted area of a control-room officer (realm role `monitor`). */
export type MonitorScope = {
  id: string;
  keycloak_sub: string;
  username: string;
  state_code: string;
  /** null = the whole state. */
  district: string | null;
};

/** Control-room officer account (Keycloak `monitor` role) joined with granted areas. */
export type MonitorOfficer = {
  keycloak_sub: string;
  username: string;
  full_name: string | null;
  email: string | null;
  enabled: boolean;
  scopes: MonitorScope[];
};

export function listMonitorOfficers(): Promise<MonitorOfficer[]> {
  return api<MonitorOfficer[]>("/platform/monitors");
}

/** Creates the Keycloak account with only the monitor role, and its first area. */
export function createMonitor(body: {
  username: string; full_name: string; email?: string | null; temporary_password: string;
  state_code: string; district: string | null;
}): Promise<MonitorScope> {
  return api<MonitorScope>("/platform/monitors", { method: "POST", body: JSON.stringify(body), idempotencyKey: null });
}

export function setMonitorOfficerEnabled(keycloakSub: string, enabled: boolean): Promise<MonitorOfficer> {
  return api<MonitorOfficer>(`/platform/monitors/${encodeURIComponent(keycloakSub)}`, {
    method: "PATCH", body: JSON.stringify({ enabled }),
  });
}

export function addMonitorScope(keycloakSub: string, body: { state_code: string; district: string | null }): Promise<MonitorScope> {
  return api<MonitorScope>(`/platform/monitors/${encodeURIComponent(keycloakSub)}/scopes`, {
    method: "POST", body: JSON.stringify(body), idempotencyKey: null,
  });
}

export function removeMonitorScope(scopeId: string): Promise<void> {
  return api<void>(`/platform/monitors/scopes/${scopeId}`, { method: "DELETE", idempotencyKey: null });
}
