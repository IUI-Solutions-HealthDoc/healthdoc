"use client";

import { useCallback, useEffect, useState } from "react";
import { Building2, Plus, Search, Settings2, Shield, X } from "lucide-react";

import { getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import {
  listPlatformFacilities,
  type PlatformFacility,
} from "@/features/platform/api";
import { ControlRoomOfficers } from "@/features/platform/ControlRoomOfficers";
import {
  AddFacilityModal,
  formatFacilityType,
  ManageFacilityModal,
} from "@/features/platform/FacilityOnboarding";

export default function Page() {
  const { localizeField, t } = useLocale();
  const [facilities, setFacilities] = useState<PlatformFacility[]>([]);
  const [allFacilities, setAllFacilities] = useState<PlatformFacility[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  // Modal state
  const [addFacilityOpen, setAddFacilityOpen] = useState(false);
  const [addOfficerOpen, setAddOfficerOpen] = useState(false);
  const [managedFacilityId, setManagedFacilityId] = useState<string | null>(null);
  const [managedInitialNotice, setManagedInitialNotice] = useState<string | null>(null);

  const PAGE_SIZE = 8;

  const load = useCallback(async (search = "") => {
    setLoading(true);
    setError(null);
    try {
      const response = await listPlatformFacilities(search);
      setFacilities(response.items);
      setTotal(response.total);
      setAppliedQuery(search.trim());
      setPage(1);
      if (!search.trim()) {
        setAllFacilities(response.items);
      } else {
        void listPlatformFacilities("")
          .then((all) => setAllFacilities(all.items))
          .catch(() => undefined);
      }
    } catch (reason) {
      setError(getUserFacingError(reason, t("superadmin.errLoadFacilities")));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const managedFacility =
    allFacilities.find((f) => f.id === managedFacilityId) ??
    facilities.find((f) => f.id === managedFacilityId) ??
    null;

  const totalPages = Math.max(1, Math.ceil(facilities.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const paginatedFacilities = facilities.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      {/* Page Header with Primary Console Actions */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-primary">
            {t("superadmin.eyebrow")}
          </p>
          <h1 className="mt-1.5 text-3xl font-semibold tracking-tight text-foreground">
            {t("superadmin.title")}
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">
            {t("superadmin.intro")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setAddOfficerOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-4 py-2.5 text-sm font-medium text-foreground shadow-xs hover:bg-muted"
          >
            <Shield className="h-4 w-4 text-primary" />
            {t("superadmin.addOfficer")}
          </button>
          <button
            type="button"
            onClick={() => setAddFacilityOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow-xs hover:opacity-95"
          >
            <Plus className="h-4 w-4" />
            {t("superadmin.addFacility")}
          </button>
        </div>
      </div>

      {/* Search + Registered Facilities Directory (Results Directly Under Search!) */}
      <section className="surface-card overflow-hidden">
        <form
          className="border-b border-border bg-muted/20 p-4 sm:p-5"
          onSubmit={(event) => {
            event.preventDefault();
            void load(query);
          }}
        >
          <label htmlFor="superadmin-facility-search" className="block text-xs font-medium text-muted-foreground">
            {t("superadmin.searchPlaceholder")}
          </label>
          <div className="mt-1.5 flex flex-col gap-2.5 sm:flex-row">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                id="superadmin-facility-search"
                className="w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                placeholder={t("superadmin.searchPlaceholder")}
                value={query}
                maxLength={100}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="flex items-center gap-2">
              {appliedQuery ? (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setQuery("");
                    void load("");
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-3.5 py-2 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50"
                >
                  <X className="h-4 w-4" />
                  {t("superadmin.clearSearch")}
                </button>
              ) : null}
              <button
                type="submit"
                disabled={loading}
                className="inline-flex items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-95 disabled:opacity-50"
              >
                {t("common.search")}
              </button>
            </div>
          </div>
        </form>

        {error ? (
          <p role="alert" className="m-4 rounded-lg bg-danger-muted p-3 text-sm text-danger">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Building2 className="h-4 w-4 text-primary" />
            <h2 className="text-base font-semibold text-foreground">
              {t("superadmin.registered")}
            </h2>
          </div>
          <p className="text-xs font-medium text-muted-foreground">
            {t("superadmin.total", { count: total })}
          </p>
        </div>

        {loading ? (
          <p className="p-5 text-sm text-muted-foreground">{t("superadmin.loadingFacilities")}</p>
        ) : paginatedFacilities.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">{t("superadmin.noSearchMatch")}</p>
        ) : (
          <>
            <ul className="divide-y divide-border">
              {paginatedFacilities.map((facility) => {
                const typeLabel = formatFacilityType(facility.facility_type, t);
                return (
                  <li
                    key={facility.id}
                    className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between hover:bg-muted/15 transition-colors"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-semibold text-foreground">
                          {localizeField(facility.name, facility.name_hi)}
                        </p>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            facility.is_active
                              ? "bg-success-muted text-success"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {facility.is_active ? t("superadmin.active") : t("superadmin.inactive")}
                        </span>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            facility.ownership
                              ? "bg-accent text-accent-foreground"
                              : "bg-warning-muted text-warning"
                          }`}
                        >
                          {facility.ownership === "government"
                            ? t("platform.government")
                            : facility.ownership === "private"
                              ? t("platform.private")
                              : t("superadmin.ownershipNotSet")}
                        </span>
                        {typeLabel ? (
                          <span className="rounded-full border border-border bg-card px-2.5 py-0.5 text-xs text-muted-foreground">
                            {typeLabel}
                          </span>
                        ) : null}
                        {facility.has_admin === false ? (
                          <span className="rounded-full bg-warning-muted px-2.5 py-0.5 text-xs font-medium text-warning">
                            {t("superadmin.needsAdminTag")}
                          </span>
                        ) : null}
                      </div>

                      <p className="text-xs text-muted-foreground">
                        <span className="font-mono">{facility.code}</span> · {facility.state_code}
                        {facility.district ? ` · ${facility.district}` : ""}
                        {facility.hfr_facility_id ? ` · HFR ${facility.hfr_facility_id}` : ""}
                      </p>

                      {facility.publish_availability || facility.publish_pharmacy_stock ? (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {facility.publish_availability ? (
                            <span className="rounded bg-info-muted px-2 py-0.5 text-[11px] font-medium text-info">
                              {t("superadmin.publicAvailabilityTag")}
                            </span>
                          ) : null}
                          {facility.publish_pharmacy_stock ? (
                            <span className="rounded bg-info-muted px-2 py-0.5 text-[11px] font-medium text-info">
                              {t("superadmin.publicPharmacyTag")}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center">
                      <button
                        type="button"
                        onClick={() => {
                          setManagedInitialNotice(null);
                          setManagedFacilityId(facility.id);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3.5 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                      >
                        <Settings2 className="h-3.5 w-3.5" />
                        {t("superadmin.manageFacility")}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>

            {facilities.length > PAGE_SIZE ? (
              <div className="flex items-center justify-between border-t border-border bg-muted/20 px-5 py-3 text-xs">
                <span className="text-muted-foreground">
                  {t("common.pageOf", { page: currentPage, pages: totalPages })}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={currentPage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="rounded-md border border-border bg-card px-3 py-1 font-medium disabled:opacity-50"
                  >
                    {t("common.previous")}
                  </button>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="rounded-md border border-border bg-card px-3 py-1 font-medium disabled:opacity-50"
                  >
                    {t("common.next")}
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>

      {/* Control-Room Officers Directory */}
      <ControlRoomOfficers
        facilities={allFacilities}
        createOpen={addOfficerOpen}
        onOpenCreate={() => setAddOfficerOpen(true)}
        onCloseCreate={() => setAddOfficerOpen(false)}
      />

      {/* Modals */}
      <AddFacilityModal
        open={addFacilityOpen}
        onClose={() => setAddFacilityOpen(false)}
        onCreated={(created, createdNotice) => {
          setAddFacilityOpen(false);
          setAllFacilities((prev) => [created, ...prev.filter((f) => f.id !== created.id)]);
          setManagedInitialNotice(createdNotice);
          setManagedFacilityId(created.id);
          void load(appliedQuery);
        }}
      />

      <ManageFacilityModal
        facility={managedFacility}
        facilities={allFacilities}
        initialNotice={managedInitialNotice}
        onClose={() => {
          setManagedFacilityId(null);
          setManagedInitialNotice(null);
        }}
        onChanged={() => void load(appliedQuery)}
      />
    </div>
  );
}
