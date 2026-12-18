"use client";

import { useCallback, useEffect, useState } from "react";

import { listAuditLogs } from "../api";
import type { AuditLog, AuditLogFilters } from "../types";
import { translate } from "@/lib/i18n";

export function useAuditLogs(
  initial: AuditLogFilters = { action: "all", resource_type: "all", page: 1, page_size: 25 },
) {
  const [filters, setFilters] = useState<AuditLogFilters>({
    page: 1,
    page_size: 25,
    ...initial,
  });
  const [rows, setRows] = useState<AuditLog[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (filters.from && filters.to && filters.from > filters.to) {
      setRows([]);
      setTotal(0);
      setError(translate("reports.kpi.errCustomRange"));
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await listAuditLogs(filters);
      setRows(res.items);
      setTotal(filters.query?.trim() ? res.items.length : res.total);
    } catch (e) {
      setRows([]);
      setTotal(0);
      setError(e instanceof Error ? e.message : translate("audit.msg.failedToLoadAuditLogs"));
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return {
    rows,
    total,
    page: filters.page ?? 1,
    pageSize: filters.page_size ?? 25,
    loading,
    error,
    filters,
    setPage: (page: number) => setFilters((f) => ({ ...f, page: Math.max(1, page) })),
    setQuery: (query: string) => setFilters((f) => ({ ...f, query, page: 1 })),
    setAction: (action: string) => setFilters((f) => ({ ...f, action, page: 1 })),
    setResourceType: (resource_type: string) =>
      setFilters((f) => ({ ...f, resource_type, page: 1 })),
    setFrom: (from: string) => setFilters((f) => ({ ...f, from: from || undefined, page: 1 })),
    setTo: (to: string) => setFilters((f) => ({ ...f, to: to || undefined, page: 1 })),
    refresh,
  };
}
