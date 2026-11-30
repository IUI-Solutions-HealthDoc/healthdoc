"use client";

/**
 * State the control-room tabs share: the district filter, the time window and
 * the three reads behind them. It lives in the /monitor layout, so moving
 * between tabs keeps the filter and does not refetch what is already loaded.
 *
 * The board reads 15-minute captures and refreshes every minute; a failed
 * refresh keeps the last good board on screen and says it is stale rather than
 * blanking a wall display. Analytics and operations read clinical tables, so
 * they load when the filter or window changes, not on a timer.
 */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import {
  getMonitorAnalytics,
  getMonitorBoard,
  getMonitorOperations,
  type MonitorAnalytics,
  type MonitorBoard,
  type MonitorOperations,
} from "./api";

const REFRESH_MS = 60_000;
// The registers behind a new deployment often end weeks ago; 90 days shows a
// trend where 30 would show an empty month (QA 30 Nov 2026).
export const DEFAULT_DAYS = 90;
export const WINDOWS = [30, 90, 180] as const;

interface Loaded<T> {
  data: T | null;
  error: string | null;
}

interface ControlRoomState {
  district: string | null;
  setDistrict: (value: string | null) => void;
  days: number;
  setDays: (value: number) => void;
  board: Loaded<MonitorBoard>;
  analytics: Loaded<MonitorAnalytics>;
  operations: Loaded<MonitorOperations>;
}

const Ctx = createContext<ControlRoomState | null>(null);

export function useControlRoom(): ControlRoomState {
  const value = useContext(Ctx);
  if (!value) throw new Error("useControlRoom must be used inside ControlRoomProvider");
  return value;
}

function message(reason: unknown, fallback: string): string {
  return reason instanceof ApiError ? reason.message : fallback;
}

export function ControlRoomProvider({ children }: { children: ReactNode }) {
  const { t } = useLocale();
  const [district, setDistrict] = useState<string | null>(null);
  const [days, setDays] = useState<number>(DEFAULT_DAYS);
  const [board, setBoard] = useState<Loaded<MonitorBoard>>({ data: null, error: null });
  const [analytics, setAnalytics] = useState<Loaded<MonitorAnalytics>>({ data: null, error: null });
  const [operations, setOperations] = useState<Loaded<MonitorOperations>>({ data: null, error: null });

  const loadBoard = useCallback(async () => {
    try {
      const data = await getMonitorBoard(district);
      setBoard({ data, error: null });
    } catch (reason) {
      // Keep the last good board; the shell shows it as stale.
      setBoard((prev) => ({ data: prev.data, error: message(reason, t("monitor.errLoad")) }));
    }
  }, [district, t]);

  useEffect(() => {
    void loadBoard();
    const timer = window.setInterval(() => void loadBoard(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadBoard]);

  useEffect(() => {
    let current = true;
    // Drop the old window's figures at once, so a slow load never shows them
    // under the new window's heading.
    setAnalytics({ data: null, error: null });
    setOperations({ data: null, error: null });
    getMonitorAnalytics(district, days)
      .then((data) => current && setAnalytics({ data, error: null }))
      .catch((reason) => current && setAnalytics({ data: null, error: message(reason, t("monitor.an.errLoad")) }));
    getMonitorOperations(district, days)
      .then((data) => current && setOperations({ data, error: null }))
      .catch((reason) => current && setOperations({ data: null, error: message(reason, t("monitor.ops.errLoad")) }));
    return () => {
      current = false;
    };
  }, [district, days, t]);

  return (
    <Ctx.Provider value={{ district, setDistrict, days, setDays, board, analytics, operations }}>{children}</Ctx.Provider>
  );
}
