"use client";

/**
 * The frame every control-room page sits in: title, the area and time of the
 * data, the filters that page uses, and refresh. The pages themselves are in
 * the sidebar; a second row of the same links stood here and was removed (QA
 * 26 Dec 2026), so the title names the page instead.
 */
import { usePageTitle } from "@/lib/use-page-title";
import { usePathname } from "next/navigation";
import { Suspense, type ReactNode } from "react";

import { formatDateTime } from "@/lib/api";
import { RefreshButton } from "@/components/common/RefreshButton";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { districtName, stateName } from "@/lib/places";

import type { MonitorBoard } from "./api";
import { WindowPicker } from "./charts";
import { ControlRoomProvider, WINDOWS, useControlRoom } from "./ControlRoomContext";

export const MONITOR_TABS: { href: string; labelKey: MessageKey; usesWindow: boolean; usesFacility: boolean }[] = [
  // Overview shows the window buttons in its Trends section, the only part they change.
  { href: "/monitor", labelKey: "monitor.title", usesWindow: false, usesFacility: false },
  { href: "/monitor/patients", labelKey: "monitor.tab.patients", usesWindow: true, usesFacility: true },
  { href: "/monitor/doctors", labelKey: "monitor.tab.doctors", usesWindow: true, usesFacility: true },
  { href: "/monitor/pharmacy", labelKey: "monitor.tab.pharmacy", usesWindow: false, usesFacility: true },
  { href: "/monitor/diseases", labelKey: "monitor.tab.diseases", usesWindow: true, usesFacility: true },
  { href: "/monitor/records", labelKey: "monitor.tab.records", usesWindow: false, usesFacility: false },
  { href: "/monitor/diagnostics", labelKey: "monitor.tab.diagnostics", usesWindow: true, usesFacility: true },
  { href: "/monitor/services", labelKey: "monitor.tab.services", usesWindow: false, usesFacility: false },
];

function latestCapture(board: MonitorBoard): string | null {
  const times = board.facilities.map((f) => f.captured_at).filter((v): v is string => Boolean(v));
  return times.length ? times.reduce((a, b) => (a > b ? a : b)) : null;
}

export function ControlRoomLayout({ children }: { children: ReactNode }) {
  return (
    <ControlRoomProvider>
      <Shell>{children}</Shell>
    </ControlRoomProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { locale, t } = useLocale();
  const pathname = usePathname() ?? "/monitor";
  const {
    board, analytics, operations, district, setDistrict, facilityId, setFacilityId, days, setDays,
    refresh, refreshing, facilityName,
  } = useControlRoom();
  const active = MONITOR_TABS.find((tab) => tab.href === pathname) ?? MONITOR_TABS[0];
  usePageTitle(t(active.labelKey));

  if (!board.data) {
    return (
      <div className="space-y-2">
        <h1 className="text-xl font-semibold">{t(active.labelKey)}</h1>
        <p className={board.error ? "text-sm text-danger" : "text-sm text-muted-foreground"} role={board.error ? "alert" : undefined}>
          {board.error ?? t("common.loading")}
        </p>
      </div>
    );
  }

  const data = board.data;
  const area = data.areas
    .map((a) => {
      const state = stateName(a.state_code, locale);
      return a.district ? `${districtName(a.district, locale)}, ${state}` : `${state} (${t("monitor.wholeState")})`;
    })
    .join(" · ");
  const captured = latestCapture(data);
  const staleRead = (analytics.data && analytics.error) || (operations.data && operations.error) || null;

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{t(active.labelKey)}</h1>
          <p className="text-sm text-muted-foreground">
            {/* The time of the data, not of the page load: "updated 3:37 pm"
                over a 3:33 pm capture overstated how fresh it was (QA 16 Oct 2026). */}
            {area} · {captured ? `${t("monitor.dataFrom")} ${formatDateTime(captured, "Asia/Kolkata", locale)}` : t("monitor.noDataYet")}
          </p>
          {board.error ? (
            <p className="text-sm text-danger" role="alert">
              {t("monitor.stale")} {board.error}
            </p>
          ) : staleRead ? (
            <p className="text-sm text-danger" role="alert">
              {t("monitor.staleRead")} {staleRead}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="monitor-district-select" className="inline-flex items-center gap-2 font-sans text-sm">
            <span className="text-muted-foreground">{t("monitor.district")}</span>
            <select
              id="monitor-district-select"
              name="district"
              value={district ?? ""}
              onChange={(event) => setDistrict(event.target.value || null)}
              className="h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm"
            >
              <option value="">{t("monitor.allDistricts")}</option>
              {data.districts.map((name) => (
                <option key={name} value={name}>
                  {districtName(name, locale)}
                </option>
              ))}
            </select>
          </label>
          {active.usesFacility ? (
            <label htmlFor="monitor-facility-select" className="inline-flex items-center gap-2 font-sans text-sm">
              <span className="text-muted-foreground">{t("monitor.rec.facility")}</span>
              <select
                id="monitor-facility-select"
                name="facility_id"
                value={facilityId ?? ""}
                onChange={(event) => setFacilityId(event.target.value || null)}
                className="h-9 max-w-[15rem] rounded-md border border-border bg-card pl-2.5 pr-9 text-sm"
              >
                <option value="">{t("monitor.allFacilities")}</option>
                {data.facilities.map((facility) => (
                  <option key={facility.facility_id} value={facility.facility_id}>
                    {facilityName(facility.facility_id, facility.name)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {active.usesWindow ? <WindowPicker windows={WINDOWS} days={days} onChange={setDays} /> : null}
          <RefreshButton onClick={refresh} loading={refreshing} label={t("monitor.refresh")} />
        </div>
      </div>

      <Suspense fallback={null}>{children}</Suspense>
    </div>
  );
}
