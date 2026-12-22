"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { listAuditLogs } from "../api";
import type { AuditLog, AuditLogFilters } from "../types";
import { translate } from "@/lib/i18n";

function filterAuditRowsByQuery(rows: AuditLog[], query?: string): AuditLog[] {
  const q = query?.trim().toLowerCase() ?? "";
  if (!q) return rows;
  return rows.filter((row) =>
    [
      row.id,
      row.user_id,
      row.user_display,
      row.patient_uhid,
      row.patient_display,
      row.role,
      row.action,
      row.resource_type,
      row.resource_id,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(q),
  );
}

export function useAuditLogs(
  initial: AuditLogFilters = { action: "all", resource_type: "all", page: 1, page_size: 25 },
) {
  const [filters, setFilters] = useState<AuditLogFilters>({
    page: 1,
    page_size: 25,
    ...initial,
  });
  const [rawRows, setRawRows] = useState<AuditLog[]>([]);
  const [serverTotal, setServerTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { user_id, patient_id, action, resource_type, from, to, page, page_size, query } = filters;

  const refresh = useCallback(async () => {
    if (from && to && from > to) {
      setRawRows([]);
      setServerTotal(0);
      setError(translate("reports.kpi.errCustomRange"));
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      // `query` is client-side only; omit it from fetch dependencies so typing
      // in the search box filters the loaded page locally without firing
      // redundant network requests.
      const res = await listAuditLogs({
        user_id,
        patient_id,
        action,
        resource_type,
        from,
        to,
        page,
        page_size,
      });
      setRawRows(res.items);
      setServerTotal(res.total);
    } catch (e) {
      setRawRows([]);
      setServerTotal(0);
      setError(e instanceof Error ? e.message : translate("audit.msg.failedToLoadAuditLogs"));
    } finally {
      setLoading(false);
    }
  }, [user_id, patient_id, action, resource_type, from, to, page, page_size]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rows = useMemo(() => filterAuditRowsByQuery(rawRows, query), [rawRows, query]);
  const total = query?.trim() ? rows.length : serverTotal;

  return {
    rows,
    total,
    page: page ?? 1,
    pageSize: page_size ?? 25,
    loading,
    error,
    filters,
    setPage: (nextPage: number) => setFilters((f) => ({ ...f, page: Math.max(1, nextPage) })),
    setQuery: (nextQuery: string) => setFilters((f) => ({ ...f, query: nextQuery })),
    setAction: (nextAction: string) => setFilters((f) => ({ ...f, action: nextAction, page: 1 })),
    setResourceType: (nextResource: string) =>
      setFilters((f) => ({ ...f, resource_type: nextResource, page: 1 })),
    setFrom: (nextFrom: string) => setFilters((f) => ({ ...f, from: nextFrom || undefined, page: 1 })),
    setTo: (nextTo: string) => setFilters((f) => ({ ...f, to: nextTo || undefined, page: 1 })),
    refresh,
  };
}
