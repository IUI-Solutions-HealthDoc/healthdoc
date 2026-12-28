/**
 * The auditor's console. Retired from fixtures (P1.1).
 *
 * Everything here is read-only and auditor/admin gated, and every query is
 * scoped to the caller's facility server-side. No call sends a facility.
 */
import { API_BASE_URL, ApiError, api, getAccessToken } from "@/lib/api";
import type {
  AuditIntegrityCheck,
  AuditLog,
  AuditLogArchive,
  AuditLogFilters,
  DataAccessFilters,
  DataAccessLog,
  FileAccessFilters,
  FileAccessLog,
  LogFilters,
  LogPage,
} from "../types";
import { translate } from "@/lib/i18n";

function toStartOfIstDay(raw: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00+05:30` : raw;
}

function toEndOfIstDay(raw: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T23:59:59.999+05:30` : raw;
}

function logParams(filters: LogFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.query?.trim()) params.set("search", filters.query.trim());
  // Bare YYYY-MM-DD dates are expanded to full inclusive IST day boundaries so
  // selecting "To: 2026-12-18" includes all events on 18 Dec rather than cutting
  // off at 00:00:00 midnight.
  if (filters.from) params.set("date_from", toStartOfIstDay(filters.from));
  if (filters.to) params.set("date_to", toEndOfIstDay(filters.to));
  return params;
}

/** "all" is the dropdown's own placeholder. The server stores no such value, so
 *  sending it matches nothing and the default view opens empty. */
function setUnlessAll(params: URLSearchParams, name: string, value: string): void {
  if (value !== "all") params.set(name, value);
}

function auditParams(filters: AuditLogFilters): URLSearchParams {
  const params = logParams(filters);
  setUnlessAll(params, "resource_type", filters.resource_type);
  setUnlessAll(params, "action", filters.action);
  return params;
}

function setPage(params: URLSearchParams, filters: LogFilters): void {
  params.set("page", String(filters.page));
  params.set("page_size", String(filters.page_size));
}

export function listAuditLogs(filters: AuditLogFilters): Promise<LogPage<AuditLog>> {
  const params = auditParams(filters);
  setPage(params, filters);
  return api<LogPage<AuditLog>>(`/audit/logs?${params.toString()}`);
}

/**
 * GET /audit/logs/export — CSV.
 *
 * A separate endpoint rather than `?format=csv`, per §4.3: large exports are
 * explicit and audited. Requesting one writes an audit_logs row of its own
 * before the stream starts, so this call is itself a recorded event.
 */
export async function exportAuditLogsCsv(filters: AuditLogFilters): Promise<string> {
  // Raw fetch, not api(): the client unwraps a JSON envelope and this endpoint
  // streams CSV. Reusing it would throw "Malformed response" on a successful
  // export.
  const token = getAccessToken();
  const response = await fetch(
    `${API_BASE_URL}/audit/logs/export?${auditParams(filters).toString()}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  );
  if (!response.ok) {
    throw new ApiError(response.status, translate("audit.msg.auditExportFailed"));
  }
  return response.text();
}


/**
 * GET /audit/data-access — the DPDP ledger.
 *
 * data_access_log has no facility_id, so scope resolves through the patient; a
 * row with no patient cannot be attributed that way and is included rather
 * than dropped. An access ledger that quietly omits entries is worse than one
 * showing entries that need interpreting.
 */
export function listDataAccessLogs(filters: DataAccessFilters): Promise<LogPage<DataAccessLog>> {
  const params = logParams(filters);
  setUnlessAll(params, "access_channel", filters.access_channel);
  setUnlessAll(params, "flag", filters.flag);
  setPage(params, filters);
  return api<LogPage<DataAccessLog>>(`/audit/data-access?${params.toString()}`);
}

/** GET /audit/file-access — who downloaded which file, scoped via files.facility_id. */
export function listFileAccessLogs(filters: FileAccessFilters): Promise<LogPage<FileAccessLog>> {
  const params = logParams(filters);
  setUnlessAll(params, "action", filters.action);
  setPage(params, filters);
  return api<LogPage<FileAccessLog>>(`/audit/file-access?${params.toString()}`);
}

/** Every row the filters match, for a download, not only the page on screen. */
export async function readAllPages<Row, Filters extends LogFilters>(
  load: (filters: Filters) => Promise<LogPage<Row>>,
  filters: Filters,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (let page = 1; ; page += 1) {
    const { items, total } = await load({ ...filters, page, page_size: 100 });
    rows.push(...items);
    if (items.length === 0 || rows.length >= total) return rows;
  }
}

/**
 * GET /audit/integrity-checks — hash-chain verification history.
 *
 * `any_chain_invalid` is computed over the whole history rather than the page:
 * a chain that broke three months ago is still broken, and the screen should
 * lead with that instead of making an auditor page backwards to find it.
 */
export async function listIntegrityChecks(): Promise<{
  items: AuditIntegrityCheck[];
  any_chain_invalid: boolean;
}> {
  return api<{ items: AuditIntegrityCheck[]; any_chain_invalid: boolean }>(
    "/audit/integrity-checks",
  );
}

/** GET /audit/archives — partitions in object storage and whether they verified. */
export async function listArchives(): Promise<AuditLogArchive[]> {
  const response = await api<{ items: AuditLogArchive[] }>("/audit/archives");
  return response.items;
}


/**
 * GET /audit/resource-types — the resource types this facility actually has
 * rows for.
 *
 * The dropdown used to be a hand-kept list of six. The table holds more than
 * that and three of the six matched nothing, so the filter offered dead
 * options and hid most of the data at the same time. A list maintained by hand
 * cannot track a vocabulary that grows whenever a model opts into auditing.
 */
export async function listAuditResourceTypes(): Promise<string[]> {
  const response = await api<{ items: string[] }>("/audit/resource-types");
  return response.items;
}

/** POST /audit/integrity-checks/run — seal pending rows & verify hash chain for this facility. */
export async function runAuditIntegrityCheck(): Promise<{
  sealed_count: number;
  checks_created: number;
  any_chain_invalid: boolean;
}> {
  return api<{ sealed_count: number; checks_created: number; any_chain_invalid: boolean }>(
    "/audit/integrity-checks/run",
    { method: "POST" },
  );
}
