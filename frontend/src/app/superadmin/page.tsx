"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Search, Settings2, X } from "lucide-react";

import { getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import {
  getPlatformLocations,
  listPlatformFacilities,
  type PlatformFacility,
  type PlatformFacilityCounts,
  type PlatformFacilityStatusFilter,
  type PlatformLocations,
} from "@/features/platform/api";
import {
  AddFacilityDrawer,
  formatFacilityType,
  ManageFacilityDrawer,
} from "@/features/platform/FacilityOnboarding";
import { StateSelect } from "@/features/platform/LocationSelects";
import { usePageTitle } from "@/lib/use-page-title";

const PAGE_SIZE = 10;

export default function SuperadminFacilitiesPage() {
  const { localizeField, t } = useLocale();
  usePageTitle(t("superadmin.facilitiesHeading"));
  const [facilities, setFacilities] = useState<PlatformFacility[]>([]);
  const [allFacilities, setAllFacilities] = useState<PlatformFacility[]>([]);
  const [locations, setLocations] = useState<PlatformLocations | null>(null);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<PlatformFacilityCounts>({
    all: 0,
    active: 0,
    needs_setup: 0,
    inactive: 0,
  });

  // Filter & pagination state
  const [typedQuery, setTypedQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<PlatformFacilityStatusFilter>("all");
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Slide-over drawers
  const [addFacilityOpen, setAddFacilityOpen] = useState(false);
  const [managedFacilityId, setManagedFacilityId] = useState<string | null>(null);
  const [managedInitialNotice, setManagedInitialNotice] = useState<string | null>(null);

  const loadLocationsAndSources = useCallback(async () => {
    try {
      const [locs, sources] = await Promise.all([
        getPlatformLocations(),
        listPlatformFacilities({ page: 1, pageSize: 100 }),
      ]);
      setLocations(locs);
      setAllFacilities(sources.items);
    } catch {
      // Fallback gracefully; main table surfaces any backend error.
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await listPlatformFacilities({
        search: appliedQuery,
        stateCode: stateFilter,
        status: statusFilter,
        page,
        pageSize: PAGE_SIZE,
      });
      setFacilities(response.items);
      setTotal(response.total);
      if (response.counts) {
        setCounts(response.counts);
      } else {
        setCounts({
          all: response.total,
          active: response.items.filter((f) => f.is_active).length,
          needs_setup: response.items.filter(
            (f) => f.is_active && (!f.has_admin || !f.has_setup),
          ).length,
          inactive: response.items.filter((f) => !f.is_active).length,
        });
      }
    } catch (reason) {
      setError(getUserFacingError(reason, t("superadmin.errLoadFacilities")));
    } finally {
      setLoading(false);
    }
  }, [appliedQuery, stateFilter, statusFilter, page, t]);

  useEffect(() => {
    void loadLocationsAndSources();
  }, [loadLocationsAndSources]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = typedQuery.trim();
      if (next !== appliedQuery) {
        setAppliedQuery(next);
        setPage(1);
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [typedQuery, appliedQuery]);

  useEffect(() => {
    void load();
  }, [load]);

  const managedFacility =
    facilities.find((f) => f.id === managedFacilityId) ??
    allFacilities.find((f) => f.id === managedFacilityId) ??
    null;

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const showingFrom = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const showingTo = Math.min(total, page * PAGE_SIZE);

  const statusChips: ReadonlyArray<{
    key: PlatformFacilityStatusFilter;
    label: string;
    count: number;
  }> = [
    { key: "all", label: t("superadmin.filterAll"), count: counts.all },
    { key: "active", label: t("superadmin.active"), count: counts.active },
    { key: "needs_setup", label: t("superadmin.filterNeedsSetup"), count: counts.needs_setup },
    { key: "inactive", label: t("superadmin.inactive"), count: counts.inactive },
  ];

  function refreshAll() {
    void load();
    void loadLocationsAndSources();
  }

  return (
    <div className="min-w-0 space-y-4">
      {/* Page Header with Single Primary CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
            {t("superadmin.eyebrow")}
          </p>
          <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-foreground">
            {t("superadmin.facilitiesHeading")}
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t("superadmin.facilitiesIntro")}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setAddFacilityOpen(true)}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground shadow-xs hover:opacity-95"
        >
          <Plus className="h-4 w-4" />
          {t("superadmin.addFacility")}
        </button>
      </div>

      {/* Compact Data Table Card */}
      <section className="surface-card overflow-hidden">
        {/* Toolbar: Search + State dropdown + Status chips */}
        <form
          className="space-y-3 border-b border-border bg-muted/20 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            setAppliedQuery(typedQuery.trim());
            setPage(1);
          }}
        >
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                id="superadmin-facility-search"
                type="search"
                aria-label={t("superadmin.searchPlaceholder")}
                placeholder={t("superadmin.searchPlaceholder")}
                value={typedQuery}
                maxLength={100}
                onChange={(event) => setTypedQuery(event.target.value)}
                className="h-9 w-full rounded-md border border-border bg-background pl-9 pr-8 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
              {typedQuery ? (
                <button
                  type="button"
                  aria-label={t("superadmin.clearSearch")}
                  onClick={() => {
                    setTypedQuery("");
                    setAppliedQuery("");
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
                id="superadmin-facility-state-filter"
                ariaLabel={t("platform.state")}
                value={stateFilter}
                locations={locations}
                facilities={allFacilities}
                includeAllOption
                onChange={(nextCode) => {
                  setStateFilter(nextCode);
                  setPage(1);
                }}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("common.status")}>
            {statusChips.map((chip) => {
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
        </form>

        {error ? (
          <p role="alert" className="m-4 rounded-md bg-danger-muted p-3 text-sm text-danger">
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="p-5 text-sm text-muted-foreground">{t("superadmin.loadingFacilities")}</p>
        ) : facilities.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">{t("superadmin.noSearchMatch")}</p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[54rem] text-sm">
                <thead className="border-b border-border bg-muted/30 text-left font-sans text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-sans font-medium">{t("superadmin.colFacility")}</th>
                    <th className="px-3 py-2.5 font-sans font-medium">{t("platform.code")}</th>
                    <th className="px-3 py-2.5 font-sans font-medium">{t("superadmin.colLocation")}</th>
                    <th className="px-3 py-2.5 font-sans font-medium">{t("superadmin.colTypeOwnership")}</th>
                    <th className="px-3 py-2.5 font-sans font-medium">{t("superadmin.colOnboarding")}</th>
                    <th className="px-3 py-2.5 font-sans font-medium">{t("superadmin.colPublic")}</th>
                    <th className="px-3 py-2.5 font-sans font-medium">{t("common.status")}</th>
                    <th className="px-4 py-2.5 text-right font-sans font-medium">{t("superadmin.colAction")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {facilities.map((facility) => {
                    const typeLabel = formatFacilityType(facility.facility_type, t);
                    const ownershipLabel =
                      facility.ownership === "government"
                        ? t("platform.government")
                        : facility.ownership === "private"
                          ? t("platform.private")
                          : null;
                    const locationText = facility.district
                      ? `${facility.district}, ${facility.state_code}`
                      : facility.state_code;

                    const onboardingBadge =
                      facility.has_admin && facility.has_setup
                        ? {
                            label: t("superadmin.onboardingReady"),
                            cls: "bg-success-muted text-success",
                          }
                        : !facility.has_admin
                          ? {
                              label: t("superadmin.onboardingNeedsAdmin"),
                              cls: "bg-warning-muted text-warning",
                            }
                          : {
                              label: t("superadmin.onboardingNeedsSetup"),
                              cls: "bg-warning-muted text-warning",
                            };

                    return (
                      <tr key={facility.id} className="hover:bg-muted/15 transition-colors">
                        <td className="px-4 py-3 align-middle">
                          <p className="font-semibold text-foreground">
                            {localizeField(facility.name, facility.name_hi)}
                          </p>
                          {facility.hfr_facility_id ? (
                            <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                              HFR {facility.hfr_facility_id}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-3 py-3 align-middle font-mono text-xs text-foreground">
                          {facility.code}
                        </td>
                        <td className="px-3 py-3 align-middle text-xs text-foreground">
                          {locationText}
                        </td>
                        <td className="px-3 py-3 align-middle text-xs">
                          <div className="flex flex-wrap items-center gap-1">
                            {typeLabel ? (
                              <span className="rounded border border-border bg-card px-1.5 py-0.5 text-xs text-foreground">
                                {typeLabel}
                              </span>
                            ) : null}
                            {ownershipLabel ? (
                              <span className="rounded bg-accent px-1.5 py-0.5 text-xs font-medium text-accent-foreground">
                                {ownershipLabel}
                              </span>
                            ) : (
                              <span className="rounded bg-warning-muted px-1.5 py-0.5 text-xs font-medium text-warning">
                                {t("superadmin.ownershipNotSet")}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${onboardingBadge.cls}`}>
                            {onboardingBadge.label}
                          </span>
                        </td>
                        <td className="px-3 py-3 align-middle">
                          {facility.publish_availability || facility.publish_pharmacy_stock ? (
                            <div className="flex flex-wrap gap-1">
                              {facility.publish_availability ? (
                                <span className="rounded bg-info-muted px-1.5 py-0.5 text-[11px] font-medium text-info">
                                  {t("superadmin.publicAvailabilityTag")}
                                </span>
                              ) : null}
                              {facility.publish_pharmacy_stock ? (
                                <span className="rounded bg-info-muted px-1.5 py-0.5 text-[11px] font-medium text-info">
                                  {t("superadmin.publicPharmacyTag")}
                                </span>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-middle">
                          <span
                            className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${
                              facility.is_active
                                ? "bg-success-muted text-success"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {facility.is_active ? t("superadmin.active") : t("superadmin.inactive")}
                          </span>
                        </td>
                        <td className="sticky right-0 bg-card px-4 py-3 text-right align-middle">
                          <button
                            type="button"
                            onClick={() => {
                              setManagedInitialNotice(null);
                              setManagedFacilityId(facility.id);
                            }}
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
                {t("superadmin.showingRangeFacilities", {
                  from: showingFrom,
                  to: showingTo,
                  total,
                })}
              </span>
              {totalPages > 1 ? (
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground">
                    {t("common.pageOf", { page, pages: totalPages })}
                  </span>
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="rounded border border-border bg-card px-2.5 py-1 font-medium disabled:opacity-50"
                  >
                    {t("common.previous")}
                  </button>
                  <button
                    type="button"
                    disabled={page >= totalPages}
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

      {/* Slide-Over Drawers */}
      <AddFacilityDrawer
        open={addFacilityOpen}
        locations={locations}
        facilities={allFacilities}
        onClose={() => setAddFacilityOpen(false)}
        onCreated={(created, createdNotice) => {
          setAddFacilityOpen(false);
          setAllFacilities((prev) => [created, ...prev.filter((f) => f.id !== created.id)]);
          setManagedInitialNotice(createdNotice);
          setManagedFacilityId(created.id);
          refreshAll();
        }}
      />

      <ManageFacilityDrawer
        facility={managedFacility}
        facilities={allFacilities}
        locations={locations}
        initialNotice={managedInitialNotice}
        onClose={() => {
          setManagedFacilityId(null);
          setManagedInitialNotice(null);
        }}
        onChanged={refreshAll}
      />
    </div>
  );
}
