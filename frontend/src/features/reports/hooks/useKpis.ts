"use client";

import { useCallback, useEffect, useState } from "react";

import { translate } from "@/lib/i18n";

import { listKpis } from "../api";
import type { KpiPeriod, KpiSnapshot } from "../types";

export function useKpis(initialPeriod: KpiPeriod = "7d") {
  const [period, setPeriod] = useState<KpiPeriod>(initialPeriod);
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [items, setItems] = useState<KpiSnapshot[]>([]);
  const [periodStart, setPeriodStart] = useState<string | null>(null);
  const [periodEnd, setPeriodEnd] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (period === "custom" && (!customFrom || !customTo)) return;
    if (period === "custom" && customFrom > customTo) {
      setError(translate("reports.kpi.errCustomRange"));
      setItems([]);
      setPeriodStart(null);
      setPeriodEnd(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await listKpis(period, customFrom || undefined, customTo || undefined);
      setItems(res.items);
      setPeriodStart(res.period_start);
      setPeriodEnd(res.period_end);
    } catch (e) {
      setError(e instanceof Error ? e.message : translate("reports.kpi.errLoad"));
    } finally {
      setLoading(false);
    }
  }, [period, customFrom, customTo]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return {
    items,
    periodStart,
    periodEnd,
    loading,
    error,
    period,
    setPeriod,
    customFrom,
    customTo,
    setCustomFrom,
    setCustomTo,
    refresh,
  };
}
