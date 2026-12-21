"use client";

/**
 * Control-room officers: state or district health officials who watch
 * hospitals on /monitor. Each has a Keycloak account with only the monitor
 * role and no hospital, and sees only the areas granted here: a whole state,
 * or named districts in it. Removing an officer's last area closes their
 * board (it is refused, never shown empty).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { MapPin, Plus, Search, Settings2, Shield, Trash2, X } from "lucide-react";

import { Drawer } from "@/components/ui/Drawer";
import { ApiError, getUserFacingError } from "@/lib/api";
import { translate, useLocale } from "@/lib/i18n";

import {
  addMonitorScope,
  createMonitor,
  listMonitorOfficers,
  removeMonitorScope,
  setMonitorOfficerEnabled,
  type MonitorOfficer,
  type MonitorScope,
  type PlatformFacility,
  type PlatformLocations,
} from "./api";
import { DistrictSelect, isValidIndianStateCode, StateSelect } from "./LocationSelects";

const inputCls =
  "w-full h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20";
const labelCls = "block font-sans text-xs font-medium text-foreground";
const primaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground hover:opacity-95 disabled:opacity-50";
const secondaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3.5 py-2 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50";
const dangerBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-95 disabled:opacity-50";

const USERNAME = /^(?=.{3,100}$)[A-Za-z][A-Za-z0-9._-]*[A-Za-z0-9]$/;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PAGE_SIZE = 10;

type OfficerStatusFilter = "all" | "active" | "unassigned" | "disabled";

type OfficerFieldErrors = Partial<
  Record<"username" | "full_name" | "email" | "temporary_password" | "state_code", string>
>;

function errorCodeOf(reason: unknown): string | undefined {
  if (!(reason instanceof ApiError)) return undefined;
  const p = reason.payload as { code?: unknown; detail?: { code?: unknown } } | undefined;
  if (typeof p?.code === "string") return p.code;
  if (typeof p?.detail?.code === "string") return p.detail.code;
  return undefined;
}

function extract422Fields(reason: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!(reason instanceof ApiError) || reason.code !== 422) return out;
  const payload = reason.payload as unknown;
  const detail = Array.isArray(payload)
    ? payload
    : (payload as { detail?: unknown } | undefined)?.detail;
  if (!Array.isArray(detail)) return out;
  for (const item of detail as Array<{ loc?: unknown[]; msg?: unknown }>) {
    const field = String((item.loc ?? []).slice(-1)[0] ?? "");
    const msg = String(item.msg ?? "").trim();
    if (field && msg && !out[field]) out[field] = msg;
  }
  return out;
}

function said(reason: unknown, fallback: string): string {
  const fields = extract422Fields(reason);
  const parts = Object.entries(fields).map(([k, v]) => `${k}: ${v}`);
  if (parts.length > 0) return parts.join("; ");
  return getUserFacingError(reason, fallback);
}

function areaLabel(scope: Pick<MonitorScope, "state_code" | "district">): string {
  return scope.district
    ? `${scope.district}, ${scope.state_code}`
    : translate("platform.msg.stateCodeWholeState", undefined, { state_code: scope.state_code });
}

export function ControlRoomOfficers({
  facilities = [],
  locations = null,
  createOpen,
  onOpenCreate,
  onCloseCreate,
}: {
  facilities?: PlatformFacility[];
  locations?: PlatformLocations | null;
  createOpen: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
}) {
  const { t } = useLocale();
  const [officers, setOfficers] = useState<MonitorOfficer[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pageNotice, setPageNotice] = useState<string | null>(null);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  // Toolbar filter & pagination state
  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<OfficerStatusFilter>("all");
  const [page, setPage] = useState(1);

  // Selected officer for right slide-over Manage drawer
  const [managedSub, setManagedSub] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);

  // Create officer drawer form state
  const [form, setForm] = useState({
    username: "",
    full_name: "",
    email: "",
    temporary_password: "",
    state_code: "",
    district: "",
  });
  const [fieldErrors, setFieldErrors] = useState<OfficerFieldErrors>({});
  const [createError, setCreateError] = useState<string | null>(null);

  // Add area draft inside Manage drawer
  const [extra, setExtra] = useState({ state_code: "", district: "" });
  const [extraError, setExtraError] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      setOfficers(await listMonitorOfficers());
      setLoadError(null);
    } catch (reason) {
      setLoadError(getUserFacingError(reason, translate("platform.errOfficersLoad")));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!createOpen) return;
    setCreateError(null);
    setFieldErrors({});
  }, [createOpen]);

  useEffect(() => {
    setExtra({ state_code: "", district: "" });
    setExtraError(undefined);
    setConfirmDisable(false);
    setDrawerError(null);
    setDrawerNotice(null);
  }, [managedSub]);

  const sortedOfficers = useMemo(() => {
    return [...(officers ?? [])].sort((a, b) => a.username.localeCompare(b.username));
  }, [officers]);

  // Apply search + state filter first so status chip counts stay accurate for current query.
  const queryFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const st = stateFilter.trim().toUpperCase();
    return sortedOfficers.filter((o) => {
      if (st && !o.scopes.some((s) => s.state_code.toUpperCase() === st)) return false;
      if (!q) return true;
      return (
        o.username.toLowerCase().includes(q) ||
        (o.full_name ?? "").toLowerCase().includes(q) ||
        (o.email ?? "").toLowerCase().includes(q) ||
        o.scopes.some(
          (s) =>
            s.state_code.toLowerCase().includes(q) ||
            (s.district ?? "").toLowerCase().includes(q),
        )
      );
    });
  }, [sortedOfficers, search, stateFilter]);

  const statusCounts = useMemo(
    () => ({
      all: queryFiltered.length,
      active: queryFiltered.filter((o) => o.enabled).length,
      unassigned: queryFiltered.filter((o) => o.scopes.length === 0).length,
      disabled: queryFiltered.filter((o) => !o.enabled).length,
    }),
    [queryFiltered],
  );

  const filteredOfficers = useMemo(() => {
    if (statusFilter === "active") return queryFiltered.filter((o) => o.enabled);
    if (statusFilter === "unassigned") return queryFiltered.filter((o) => o.scopes.length === 0);
    if (statusFilter === "disabled") return queryFiltered.filter((o) => !o.enabled);
    return queryFiltered;
  }, [queryFiltered, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredOfficers.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const startIdx = (currentPage - 1) * PAGE_SIZE;
  const pageItems = filteredOfficers.slice(startIdx, startIdx + PAGE_SIZE);
  const showingFrom = filteredOfficers.length === 0 ? 0 : startIdx + 1;
  const showingTo = Math.min(filteredOfficers.length, startIdx + PAGE_SIZE);

  const managedOfficer = useMemo(
    () => (officers ?? []).find((o) => o.keycloak_sub === managedSub) ?? null,
    [officers, managedSub],
  );

  function validateCreate(): OfficerFieldErrors {
    const errs: OfficerFieldErrors = {};
    if (!USERNAME.test(form.username.trim())) {
      errs.username = t("platform.errFieldOfficerUsername");
    }
    if (!form.full_name.trim()) {
      errs.full_name = t("platform.errFieldFullName");
    }
    if (form.email.trim() && !EMAIL.test(form.email.trim())) {
      errs.email = t("platform.errFieldEmail");
    }
    if (form.temporary_password.length < 8) {
      errs.temporary_password = t("platform.errFieldPassword");
    }
    if (!isValidIndianStateCode(form.state_code)) {
      errs.state_code = t("platform.errFieldState");
    }
    return errs;
  }

  async function handleCreateOfficer(event: React.FormEvent) {
    event.preventDefault();
    const errs = validateCreate();
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setCreateError(null);
      return;
    }

    setBusy(true);
    setCreateError(null);
    setFieldErrors({});
    setPageNotice(null);
    try {
      const created = await createMonitor({
        username: form.username.trim(),
        full_name: form.full_name.trim(),
        email: form.email.trim() || null,
        temporary_password: form.temporary_password,
        state_code: form.state_code.trim().toUpperCase(),
        district: form.district.trim() || null,
      });
      setForm({
        username: "",
        full_name: "",
        email: "",
        temporary_password: "",
        state_code: "",
        district: "",
      });
      setPageNotice(
        translate("platform.msg.usernameCanSignInAndSee", undefined, {
          username: created.username,
          created: areaLabel(created),
        }),
      );
      onCloseCreate();
      await load();
    } catch (reason) {
      const code = errorCodeOf(reason);
      const serverFields = extract422Fields(reason);
      if (code === "password_policy_violation") {
        setFieldErrors({
          temporary_password: getUserFacingError(reason, t("platform.errFieldPassword")),
        });
      } else if (code === "username_in_use" || code === "username_taken") {
        setFieldErrors({
          username: getUserFacingError(reason, t("platform.errFieldOfficerUsername")),
        });
      } else if (code === "email_in_use" || code === "invalid_email") {
        setFieldErrors({ email: getUserFacingError(reason, t("platform.errFieldEmail")) });
      } else if (code === "invalid_state_code") {
        setFieldErrors({ state_code: getUserFacingError(reason, t("platform.errFieldState")) });
      } else if (Object.keys(serverFields).length > 0) {
        setFieldErrors({
          username: serverFields.username,
          full_name: serverFields.full_name,
          email: serverFields.email,
          temporary_password: serverFields.temporary_password,
          state_code: serverFields.state_code,
        });
      } else {
        setCreateError(said(reason, t("platform.errOfficer")));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveScope(scope: MonitorScope, officer: MonitorOfficer) {
    setBusy(true);
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      await removeMonitorScope(scope.id);
      setDrawerNotice(
        officer.scopes.length === 1
          ? translate("platform.msg.usernameHasNoAreaLeftTheir", undefined, {
              username: officer.username,
            })
          : translate("platform.msg.scopeRemovedFromUsername", undefined, {
              scope: areaLabel(scope),
              username: officer.username,
            }),
      );
      await load();
    } catch (reason) {
      setDrawerError(said(reason, t("platform.errRemoveArea")));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled(officer: MonitorOfficer, nextEnabled: boolean) {
    setBusy(true);
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      await setMonitorOfficerEnabled(officer.keycloak_sub, nextEnabled);
      setConfirmDisable(false);
      setDrawerNotice(
        nextEnabled
          ? translate("platform.officerEnabledNotice", undefined, { username: officer.username })
          : translate("platform.officerDisabledNotice", undefined, { username: officer.username }),
      );
      await load();
    } catch (reason) {
      setDrawerError(said(reason, t("platform.errOfficerStatus")));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddScope(officer: MonitorOfficer) {
    const st = extra.state_code.trim().toUpperCase();
    if (!isValidIndianStateCode(st)) {
      setExtraError(t("platform.errFieldState"));
      return;
    }
    setExtraError(undefined);
    setBusy(true);
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      const added = await addMonitorScope(officer.keycloak_sub, {
        state_code: st,
        district: extra.district.trim() || null,
      });
      setExtra({ state_code: "", district: "" });
      setDrawerNotice(
        translate("platform.msg.usernameCanNowAlsoSeeAdded", undefined, {
          username: officer.username,
          added: areaLabel(added),
        }),
      );
      await load();
    } catch (reason) {
      setDrawerError(said(reason, t("platform.errAddArea")));
    } finally {
      setBusy(false);
    }
  }

  const filterChips: ReadonlyArray<{ key: OfficerStatusFilter; label: string; count: number }> = [
    { key: "all", label: t("superadmin.filterAll"), count: statusCounts.all },
    { key: "active", label: t("superadmin.active"), count: statusCounts.active },
    { key: "unassigned", label: t("superadmin.filterUnassigned"), count: statusCounts.unassigned },
    { key: "disabled", label: t("platform.officerDisabledBadge"), count: statusCounts.disabled },
  ];

  return (
    <>
      <section className="surface-card overflow-hidden" aria-label={t("platform.officersTitle")}>
        {/* Toolbar: Search + State dropdown + Status filter chips */}
        <div className="space-y-3 border-b border-border bg-muted/20 p-4">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                id="superadmin-officers-search"
                type="search"
                aria-label={t("superadmin.officersSearchPlaceholder")}
                placeholder={t("superadmin.officersSearchPlaceholder")}
                value={search}
                maxLength={100}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                className="h-9 w-full rounded-md border border-border bg-background pl-9 pr-8 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
              {search ? (
                <button
                  type="button"
                  aria-label={t("superadmin.clearSearch")}
                  onClick={() => {
                    setSearch("");
                    setPage(1);
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>

            <div className="w-full sm:w-56">
              <StateSelect
                id="superadmin-officers-state-filter"
                ariaLabel={t("platform.state")}
                value={stateFilter}
                locations={locations}
                facilities={facilities}
                includeAllOption
                onChange={(nextCode) => {
                  setStateFilter(nextCode);
                  setPage(1);
                }}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("common.status")}>
              {filterChips.map((chip) => {
                const active = statusFilter === chip.key;
                return (
                  <button
                    key={chip.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setStatusFilter(chip.key);
                      setPage(1);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-card text-foreground hover:bg-muted"
                    }`}
                  >
                    <span>{chip.label}</span>
                    <span className={active ? "opacity-90" : "text-muted-foreground"}>
                      ({chip.count})
                    </span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={onOpenCreate}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted sm:hidden"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("superadmin.addOfficerShort")}
            </button>
          </div>
        </div>

        {pageNotice ? (
          <p className="m-4 rounded-md bg-success-muted p-3 text-sm text-success" role="status">
            {pageNotice}
          </p>
        ) : null}
        {loadError ? (
          <p className="m-4 rounded-md bg-danger-muted p-3 text-sm text-danger" role="alert">
            {loadError}
          </p>
        ) : null}

        {officers === null && !loadError ? (
          <p className="p-5 text-sm text-muted-foreground">{t("platform.loadingOfficers")}</p>
        ) : sortedOfficers.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">{t("platform.noOfficers")}</p>
        ) : filteredOfficers.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">{t("superadmin.noOfficersMatch")}</p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-sm">
                <thead className="border-b border-border bg-muted/30 text-left font-sans text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-sans font-medium">{t("superadmin.colOfficer")}</th>
                    <th className="px-4 py-2.5 font-sans font-medium">{t("common.status")}</th>
                    <th className="px-4 py-2.5 font-sans font-medium">{t("platform.assignedAreas")}</th>
                    <th className="px-4 py-2.5 text-right font-sans font-medium">{t("superadmin.colAction")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {pageItems.map((officer) => {
                    const visibleScopes = officer.scopes.slice(0, 3);
                    const overflowCount = officer.scopes.length - visibleScopes.length;
                    return (
                      <tr key={officer.keycloak_sub} className="hover:bg-muted/15 transition-colors">
                        <td className="px-4 py-3 align-middle">
                          <p className="font-semibold text-foreground">{officer.username}</p>
                          {officer.full_name || officer.email ? (
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              {[officer.full_name, officer.email].filter(Boolean).join(" · ")}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 align-middle">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${
                                officer.enabled
                                  ? "bg-success-muted text-success"
                                  : "bg-muted text-muted-foreground"
                              }`}
                            >
                              {officer.enabled ? t("superadmin.active") : t("platform.officerDisabledBadge")}
                            </span>
                            {officer.scopes.length === 0 ? (
                              <span className="inline-block rounded bg-warning-muted px-1.5 py-0.5 text-xs font-medium text-warning">
                                {t("platform.officerNoAreasBadge")}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-middle">
                          {officer.scopes.length === 0 ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {visibleScopes.map((scope) => (
                                <span
                                  key={scope.id}
                                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-1.5 py-0.5 text-xs text-foreground"
                                >
                                  <MapPin className="h-3 w-3 text-primary" />
                                  {areaLabel(scope)}
                                </span>
                              ))}
                              {overflowCount > 0 ? (
                                <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
                                  +{overflowCount}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-middle">
                          <button
                            type="button"
                            onClick={() => setManagedSub(officer.keycloak_sub)}
                            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-semibold text-foreground hover:bg-muted"
                          >
                            <Settings2 className="h-3.5 w-3.5" />
                            {t("superadmin.manageFacility")}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-2.5 text-xs">
              <span className="text-muted-foreground">
                {t("superadmin.showingRangeOfficers", {
                  from: showingFrom,
                  to: showingTo,
                  total: filteredOfficers.length,
                })}
              </span>
              {totalPages > 1 ? (
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground">
                    {t("common.pageOf", { page: currentPage, pages: totalPages })}
                  </span>
                  <button
                    type="button"
                    disabled={currentPage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="rounded border border-border bg-card px-2.5 py-1 font-medium disabled:opacity-50"
                  >
                    {t("common.previous")}
                  </button>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="rounded border border-border bg-card px-2.5 py-1 font-medium disabled:opacity-50"
                  >
                    {t("common.next")}
                  </button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </section>

      {/* Manage Officer Slide-Over Drawer */}
      <Drawer
        open={Boolean(managedOfficer)}
        onClose={() => setManagedSub(null)}
        title={
          managedOfficer
            ? translate("platform.manageOfficerTitle", undefined, { username: managedOfficer.username })
            : ""
        }
        subtitle={
          managedOfficer
            ? [managedOfficer.full_name, managedOfficer.email].filter(Boolean).join(" · ") || undefined
            : undefined
        }
        disableClose={busy}
        actions={
          <button
            type="button"
            className={secondaryBtn}
            onClick={() => setManagedSub(null)}
            disabled={busy}
          >
            {t("common.close")}
          </button>
        }
      >
        {managedOfficer ? (
          <div className="space-y-6">
            {drawerNotice ? (
              <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">
                {drawerNotice}
              </p>
            ) : null}
            {drawerError ? (
              <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
                {drawerError}
              </p>
            ) : null}

            {/* Assigned Monitoring Areas */}
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <MapPin className="h-4 w-4 text-primary" />
                  {t("platform.assignedAreas")}
                </h3>
                <span className="text-xs text-muted-foreground">{managedOfficer.scopes.length}</span>
              </div>

              {managedOfficer.scopes.length === 0 ? (
                <p className="rounded-md border border-border bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                  {t("platform.officerNoAreasHint")}
                </p>
              ) : (
                <ul className="divide-y divide-border rounded-md border border-border">
                  {managedOfficer.scopes.map((scope) => (
                    <li
                      key={scope.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <MapPin className="h-3.5 w-3.5 text-primary" />
                        {areaLabel(scope)}
                      </span>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-danger hover:underline disabled:opacity-50"
                        disabled={busy}
                        aria-label={translate("platform.msg.removeScopeFromUsername", undefined, {
                          scope: areaLabel(scope),
                          username: managedOfficer.username,
                        })}
                        onClick={() => void handleRemoveScope(scope, managedOfficer)}
                      >
                        <Trash2 className="h-3 w-3" />
                        {t("platform.remove")}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <hr className="border-border" />

            {/* Grant New Monitoring Area */}
            <section className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">{t("platform.addAreaLabel")}</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">{t("platform.districtHelper")}</p>
              </div>
              <div className="space-y-3">
                <div>
                  <label htmlFor={`add-state-${managedOfficer.keycloak_sub}`} className={labelCls}>
                    {t("platform.state")} *
                  </label>
                  <div className="mt-1.5">
                    <StateSelect
                      id={`add-state-${managedOfficer.keycloak_sub}`}
                      ariaLabel={translate("platform.msg.stateToAddForUsername", undefined, {
                        username: managedOfficer.username,
                      })}
                      value={extra.state_code}
                      locations={locations}
                      facilities={facilities}
                      disabled={busy}
                      invalid={Boolean(extraError)}
                      onChange={(nextCode) => {
                        setExtra((prev) => ({
                          state_code: nextCode,
                          district: nextCode !== prev.state_code ? "" : prev.district,
                        }));
                        setExtraError(undefined);
                      }}
                    />
                  </div>
                  {extraError ? (
                    <p role="alert" className="mt-1 text-xs text-danger">{extraError}</p>
                  ) : null}
                </div>

                <div>
                  <label htmlFor={`add-district-${managedOfficer.keycloak_sub}`} className={labelCls}>
                    {t("platform.districtOptional")}
                  </label>
                  <div className="mt-1.5">
                    <DistrictSelect
                      id={`add-district-${managedOfficer.keycloak_sub}`}
                      ariaLabel={translate("platform.msg.districtToAddForUsername", undefined, {
                        username: managedOfficer.username,
                      })}
                      stateCode={extra.state_code}
                      value={extra.district}
                      locations={locations}
                      facilities={facilities}
                      mode="officer"
                      disabled={busy}
                      onChange={(nextDistrict) =>
                        setExtra((prev) => ({ ...prev, district: nextDistrict }))
                      }
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    className={primaryBtn}
                    disabled={busy}
                    onClick={() => void handleAddScope(managedOfficer)}
                  >
                    {t("platform.addArea")}
                  </button>
                </div>
              </div>
            </section>

            <hr className="border-border" />

            {/* Account Status */}
            <section className="space-y-3">
              <div className="flex items-start gap-2">
                <Shield className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <div>
                  <h3 className="text-sm font-semibold text-foreground">{t("common.status")}</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">{t("platform.officersIntro")}</p>
                </div>
              </div>
              <div className="rounded-lg border border-border bg-muted/20 p-3.5">
                {!confirmDisable ? (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span
                      className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                        managedOfficer.enabled
                          ? "bg-success-muted text-success"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {managedOfficer.enabled ? t("superadmin.active") : t("platform.officerDisabledBadge")}
                    </span>
                    {managedOfficer.enabled ? (
                      <button
                        type="button"
                        className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger-muted/40 disabled:opacity-50"
                        disabled={busy}
                        onClick={() => setConfirmDisable(true)}
                      >
                        {t("platform.disableOfficer")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={primaryBtn}
                        disabled={busy}
                        onClick={() => void handleToggleEnabled(managedOfficer, true)}
                      >
                        {t("platform.enableOfficer")}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      className={secondaryBtn}
                      disabled={busy}
                      onClick={() => setConfirmDisable(false)}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className={dangerBtn}
                      disabled={busy}
                      onClick={() => void handleToggleEnabled(managedOfficer, false)}
                    >
                      {t("platform.confirmDisableOfficer")}
                    </button>
                  </div>
                )}
              </div>
            </section>
          </div>
        ) : null}
      </Drawer>

      {/* Add Control-Room Officer Slide-Over Drawer */}
      <Drawer
        open={createOpen}
        onClose={onCloseCreate}
        title={t("platform.addOfficerModalTitle")}
        subtitle={t("platform.addOfficerModalSubtitle")}
        disableClose={busy}
        actions={
          <>
            <button type="button" className={secondaryBtn} onClick={onCloseCreate} disabled={busy}>
              {t("common.cancel")}
            </button>
            <button type="submit" form="add-officer-form" className={primaryBtn} disabled={busy}>
              {t("platform.createOfficer")}
            </button>
          </>
        }
      >
        <form
          id="add-officer-form"
          autoComplete="off"
          className="space-y-4"
          onSubmit={(e) => void handleCreateOfficer(e)}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="officer-create-username" className={labelCls}>
                {t("platform.officerUsername")} *
              </label>
              <input
                id="officer-create-username"
                name="control_officer_username"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.officerUsernamePlaceholder")}
                value={form.username}
                maxLength={100}
                aria-invalid={Boolean(fieldErrors.username) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, username: e.target.value.trim() }));
                  setFieldErrors((fe) => ({ ...fe, username: undefined }));
                }}
              />
              {fieldErrors.username ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.username}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-fullname" className={labelCls}>
                {t("platform.officerFullName")} *
              </label>
              <input
                id="officer-create-fullname"
                name="control_officer_full_name"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.fullName")}
                value={form.full_name}
                maxLength={200}
                aria-invalid={Boolean(fieldErrors.full_name) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, full_name: e.target.value }));
                  setFieldErrors((fe) => ({ ...fe, full_name: undefined }));
                }}
              />
              {fieldErrors.full_name ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.full_name}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-email" className={labelCls}>
                {t("platform.emailOptional")}
              </label>
              <input
                id="officer-create-email"
                name="control_officer_email"
                type="email"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.emailOptional")}
                value={form.email}
                aria-invalid={Boolean(fieldErrors.email) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, email: e.target.value.trim() }));
                  setFieldErrors((fe) => ({ ...fe, email: undefined }));
                }}
              />
              {fieldErrors.email ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.email}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-password" className={labelCls}>
                {t("platform.tempPassword")} *
              </label>
              <input
                id="officer-create-password"
                name="control_officer_temp_password"
                type="password"
                autoComplete="new-password"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.tempPassword8")}
                value={form.temporary_password}
                aria-invalid={Boolean(fieldErrors.temporary_password) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, temporary_password: e.target.value }));
                  setFieldErrors((fe) => ({ ...fe, temporary_password: undefined }));
                }}
              />
              {fieldErrors.temporary_password ? (
                <p role="alert" className="mt-1 text-xs text-danger">
                  {fieldErrors.temporary_password}
                </p>
              ) : (
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {t("platform.passwordPolicyHint")}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="officer-create-state" className={labelCls}>
                {t("platform.stateCode")} *
              </label>
              <div className="mt-1.5">
                <StateSelect
                  id="officer-create-state"
                  name="control_officer_state"
                  value={form.state_code}
                  locations={locations}
                  facilities={facilities}
                  disabled={busy}
                  invalid={Boolean(fieldErrors.state_code)}
                  onChange={(nextCode) => {
                    setForm((f) => ({
                      ...f,
                      state_code: nextCode,
                      district: nextCode !== f.state_code ? "" : f.district,
                    }));
                    setFieldErrors((fe) => ({ ...fe, state_code: undefined }));
                  }}
                />
              </div>
              {fieldErrors.state_code ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.state_code}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-district" className={labelCls}>
                {t("platform.districtOptional")}
              </label>
              <div className="mt-1.5">
                <DistrictSelect
                  id="officer-create-district"
                  name="control_officer_district"
                  stateCode={form.state_code}
                  value={form.district}
                  locations={locations}
                  facilities={facilities}
                  mode="officer"
                  disabled={busy}
                  onChange={(nextDistrict) => setForm((f) => ({ ...f, district: nextDistrict }))}
                />
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">{t("platform.districtHelper")}</p>
            </div>
          </div>

          {createError ? (
            <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
              {createError}
            </p>
          ) : null}
        </form>
      </Drawer>
    </>
  );
}
