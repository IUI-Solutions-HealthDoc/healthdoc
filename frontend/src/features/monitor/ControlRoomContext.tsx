"use client";

/**
 * State the control-room tabs share: the district filter, the time window and
 * the three reads behind them. It lives in the /monitor layout, so moving
 * between tabs keeps the filter and does not refetch what is already loaded.
 *
 * The board reads 15-minute captures and refreshes every minute; a failed
 * refresh keeps the last good board on screen and says it is stale rather than
 * blanking a wall display. Analytics and operations read clinical tables, so
 * they load when the filter or window changes or the officer presses refresh,
 * not on a timer. Tabs that load their own data follow `refreshKey`.
 */
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

import {
  getMonitorAnalytics,
  getMonitorBoard,
  getMonitorOperations,
  type MonitorAnalytics,
  type MonitorBoard,
  type MonitorOperations,
} from "./api";
import { formatMonitorError } from "./formatters";

const REFRESH_MS = 60_000;
// The registers behind a new deployment often end weeks ago; 90 days shows a
// trend where 30 would show an empty month (QA 30 Nov 2026).
export const DEFAULT_DAYS = 90;
export const WINDOWS = [30, 90, 180] as const;

const ANALYTICS_PATHS = new Set(["/monitor", "/monitor/patients", "/monitor/pharmacy", "/monitor/diseases"]);
const OPERATIONS_PATHS = new Set(["/monitor/patients", "/monitor/doctors"]);

interface Loaded<T> {
  data: T | null;
  error: string | null;
}

interface ControlRoomState {
  district: string | null;
  setDistrict: (value: string | null) => void;
  facilityId: string | null;
  setFacilityId: (value: string | null) => void;
  days: number;
  setDays: (value: number) => void;
  board: Loaded<MonitorBoard>;
  analytics: Loaded<MonitorAnalytics>;
  operations: Loaded<MonitorOperations>;
  /** Reload what is on screen now, keeping the old figures until the new ones arrive. */
  refresh: () => void;
  refreshing: boolean;
  refreshKey: number;
  /** A facility's name in the chosen language, wherever only its id and English name are known. */
  facilityName: (facilityId: string | null | undefined, name: string) => string;
}

const Ctx = createContext<ControlRoomState | null>(null);

export function useControlRoom(): ControlRoomState {
  const value = useContext(Ctx);
  if (!value) throw new Error("useControlRoom must be used inside ControlRoomProvider");
  return value;
}

export function ControlRoomProvider({ children }: { children: ReactNode }) {
  const { localizeField, t } = useLocale();
  const pathname = usePathname() ?? "/monitor";
  const [district, setDistrictState] = useState<string | null>(null);
  const [facilityId, setFacilityId] = useState<string | null>(null);
  const [days, setDays] = useState<number>(DEFAULT_DAYS);
  const [board, setBoard] = useState<Loaded<MonitorBoard>>({ data: null, error: null });
  const [analytics, setAnalytics] = useState<Loaded<MonitorAnalytics>>({ data: null, error: null });
  const [operations, setOperations] = useState<Loaded<MonitorOperations>>({ data: null, error: null });

  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const setDistrict = useCallback((value: string | null) => {
    setDistrictState(value);
    setFacilityId(null);
  }, []);

  const analyticsKeyRef = useRef<string | null>(null);
  const operationsKeyRef = useRef<string | null>(null);

  const loadBoard = useCallback(async () => {
    try {
      const data = await getMonitorBoard(district);
      setBoard({ data, error: null });
    } catch (reason) {
      // Keep the last good board; the shell shows it as stale.
      setBoard((prev) => ({ data: prev.data, error: formatMonitorError(reason, t("monitor.errLoad"), t) }));
    }
  }, [district, t]);

  useEffect(() => {
    void loadBoard();
    const timer = window.setInterval(() => void loadBoard(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadBoard]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    setRefreshKey((key) => key + 1);
    void loadBoard().finally(() => setRefreshing(false));
  }, [loadBoard]);

  const facilities = board.data?.facilities;
  const facilityName = useCallback(
    (id: string | null | undefined, name: string) =>
      localizeField(name, facilities?.find((row) => (id ? row.facility_id === id : row.name === name))?.name_hi),
    [facilities, localizeField],
  );

  // Keep facilityId valid against the active district's facility list.
  useEffect(() => {
    if (!facilityId || !board.data) return;
    if (!board.data.facilities.some((f) => f.facility_id === facilityId)) {
      setFacilityId(null);
    }
  }, [board.data, facilityId]);

  // Overview stays multi-facility; detail tabs narrow by the selected facility.
  const effectiveAnalyticsFacilityId = pathname === "/monitor" ? null : facilityId;
  const analyticsKey = `${district ?? ""}|${effectiveAnalyticsFacilityId ?? ""}|${days}`;
  const operationsKey = `${district ?? ""}|${facilityId ?? ""}|${days}`;

  // Drop cached analytics/operations when their filter or window changes so stale figures never show.
  useEffect(() => {
    analyticsKeyRef.current = null;
    setAnalytics({ data: null, error: null });
  }, [analyticsKey]);

  useEffect(() => {
    operationsKeyRef.current = null;
    setOperations({ data: null, error: null });
  }, [operationsKey]);

  const needsAnalytics = ANALYTICS_PATHS.has(pathname);
  const needsOperations = OPERATIONS_PATHS.has(pathname);

  // A read cut short (another tab, another language) must be allowed to run
  // again: its key is dropped, or the tab would say "Loading" for good.
  const analyticsLoad = `${analyticsKey}|${refreshKey}`;
  useEffect(() => {
    if (!needsAnalytics || analyticsKeyRef.current === analyticsLoad) return;
    let current = true;
    let settled = false;
    analyticsKeyRef.current = analyticsLoad;
    getMonitorAnalytics(district, days, effectiveAnalyticsFacilityId)
      .then((data) => {
        settled = true;
        if (current) setAnalytics({ data, error: null });
      })
      .catch((reason) => {
        settled = true;
        if (!current) return;
        analyticsKeyRef.current = null;
        // Figures of this same filter stay; the shell says they are not fresh.
        setAnalytics((prev) => ({ data: prev.data, error: formatMonitorError(reason, t("monitor.an.errLoad"), t) }));
      });
    return () => {
      current = false;
      if (!settled) analyticsKeyRef.current = null;
    };
  }, [needsAnalytics, analyticsLoad, district, days, effectiveAnalyticsFacilityId, t]);

  const operationsLoad = `${operationsKey}|${refreshKey}`;
  useEffect(() => {
    if (!needsOperations || operationsKeyRef.current === operationsLoad) return;
    let current = true;
    let settled = false;
    operationsKeyRef.current = operationsLoad;
    getMonitorOperations(district, days, facilityId)
      .then((data) => {
        settled = true;
        if (current) setOperations({ data, error: null });
      })
      .catch((reason) => {
        settled = true;
        if (!current) return;
        operationsKeyRef.current = null;
        setOperations((prev) => ({ data: prev.data, error: formatMonitorError(reason, t("monitor.ops.errLoad"), t) }));
      });
    return () => {
      current = false;
      if (!settled) operationsKeyRef.current = null;
    };
  }, [needsOperations, operationsLoad, district, days, facilityId, t]);

  return (
    <Ctx.Provider
      value={{
        district, setDistrict, facilityId, setFacilityId, days, setDays, board, analytics, operations,
        refresh, refreshing, refreshKey, facilityName,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}
