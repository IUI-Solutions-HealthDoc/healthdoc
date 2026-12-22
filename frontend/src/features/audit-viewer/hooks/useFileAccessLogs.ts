"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { listFileAccessLogs } from "../api";
import type { FileAccessAction, FileAccessFilters, FileAccessLog } from "../types";
import { translate } from "@/lib/i18n";

export function useFileAccessLogs(initial: FileAccessFilters = { action: "all" }) {
  const [filters, setFilters] = useState<FileAccessFilters>(initial);
  const [rawRows, setRawRows] = useState<FileAccessLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // query and action are client-side filters over the loaded page.
      setRawRows(await listFileAccessLogs({}));
    } catch (reason) {
      setRawRows([]);
      setError(reason instanceof Error ? reason.message : translate("audit.msg.failedToLoadFileAccessLogs"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rows = useMemo(() => {
    const q = filters.query?.trim().toLowerCase() ?? "";
    return rawRows.filter((row) => {
      if (filters.action && filters.action !== "all" && row.action !== filters.action) {
        return false;
      }
      if (!q) return true;
      return [row.id, row.file_id, row.file_name, row.user_id, row.user_display, row.action, row.ip_address]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [rawRows, filters.query, filters.action]);

  return {
    rows,
    loading,
    error,
    filters,
    setQuery: (query: string) => setFilters((f) => ({ ...f, query })),
    setAction: (action: FileAccessAction | "all") => setFilters((f) => ({ ...f, action })),
    refresh,
  };
}
