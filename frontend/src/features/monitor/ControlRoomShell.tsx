"use client";

/**
 * The frame every control-room tab sits in: title, the area and time of the
 * data, the district filter, the time window, and the tab bar. The sidebar
 * carries the same tabs; this bar is for wall displays where it is closed.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, type ReactNode } from "react";

import { formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

import type { MonitorBoard } from "./api";
import { ControlRoomProvider, WINDOWS, useControlRoom } from "./ControlRoomContext";

export const MONITOR_TABS: { href: string; labelKey: MessageKey; usesWindow: boolean; usesFacility: boolean }[] = [
  { href: "/monitor", labelKey: "monitor.tab.overview", usesWindow: true, usesFacility: false },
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
  const { board, district, setDistrict, facilityId, setFacilityId, days, setDays } = useControlRoom();
  const active = MONITOR_TABS.find((tab) => tab.href === pathname) ?? MONITOR_TABS[0];

  if (!board.data) {
    return (
      <div className="-mt-2 space-y-2 pb-4">
        <h1 className="text-xl font-semibold">{t("monitor.title")}</h1>
        <p className={board.error ? "text-sm text-danger" : "text-sm text-muted-foreground"} role={board.error ? "alert" : undefined}>
          {board.error ?? t("common.loading")}
        </p>
      </div>
    );
  }

  const data = board.data;
  const area = data.areas
    .map((a) => (a.district ? `${a.district}, ${a.state_code}` : `${a.state_code} (${t("monitor.wholeState")})`))
    .join(" · ");
  const captured = latestCapture(data);

  return (
    <div className="-mt-2 min-w-0 space-y-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{t("monitor.title")}</h1>
          <p className="text-sm text-muted-foreground">
            {/* The time of the data, not of the page load: "updated 3:37 pm"
                over a 3:33 pm capture overstated how fresh it was (QA 16 Oct 2026). */}
            {area} · {t("monitor.dataFrom")} {captured ? formatDateTime(captured, "Asia/Kolkata", locale) : t("monitor.never")}
          </p>
          {board.error ? (
            <p className="text-sm text-danger" role="alert">
              {t("monitor.stale")} {board.error}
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
                  {name}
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
                    {facility.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {active.usesWindow ? (
            <div className="flex items-center gap-1" role="group" aria-label={t("monitor.an.windowLabel")}>
              {WINDOWS.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setDays(n)}
                  aria-pressed={days === n}
                  className={`h-9 rounded-md border px-3 text-sm font-medium transition-colors ${days === n ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:bg-muted/50"}`}
                >
                  {t("monitor.an.days", { n })}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <nav aria-label={t("monitor.tabsLabel")}>
        <ul className="flex flex-wrap gap-x-1 gap-y-0.5 border-b border-border">
          {MONITOR_TABS.map((tab) => {
            const current = tab.href === active.href;
            return (
              <li key={tab.href}>
                <Link
                  href={tab.href}
                  prefetch={false}
                  aria-current={current ? "page" : undefined}
                  className={`inline-block whitespace-nowrap border-b-2 px-2.5 py-2 text-xs sm:text-sm ${current ? "border-primary font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
                >
                  {t(tab.labelKey)}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <Suspense fallback={null}>{children}</Suspense>
    </div>
  );
}
