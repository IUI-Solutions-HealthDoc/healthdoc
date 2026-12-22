"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { listDataAccessLogs } from "../api";
import type { AccessChannel, DataAccessFilters, DataAccessLog } from "../types";
import { translate } from "@/lib/i18n";

export function useDataAccessLogs(
  initial: DataAccessFilters = { access_channel: "all" },
) {
  const [filters, setFilters] = useState<DataAccessFilters>(initial);
  const [rawRows, setRawRows] = useState<DataAccessLog[]>([]);
  /** Rows in the loaded page with no patient_id, so not facility-attributable.
   *  Surfaced rather than dropped — see the endpoint's docstring. */
  const [unattributed, setUnattributed] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { consent_id, query, access_channel } = filters;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // Only consent_id is a server filter; query & access_channel narrow locally.
      const response = await listDataAccessLogs({ consent_id });
      setRawRows(response.items);
      setUnattributed(response.unattributed_in_page);
    } catch (reason) {
      setRawRows([]);
      setUnattributed(0);
      setError(reason instanceof Error ? reason.message : translate("audit.msg.failedToLoadDataAccessLogs"));
    } finally {
      setLoading(false);
    }
  }, [consent_id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rows = useMemo(() => {
    const q = query?.trim().toLowerCase() ?? "";
    return rawRows.filter((row) => {
      if (access_channel && access_channel !== "all" && row.access_channel !== access_channel) {
        return false;
      }
      if (!q) return true;
      return [
        row.id,
        row.user_id,
        row.user_display,
        row.patient_id,
        row.patient_display,
        row.access_channel,
        row.purpose_code,
        row.resource_type,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [rawRows, query, access_channel]);

  return {
    rows,
    unattributed,
    loading,
    error,
    filters,
    setQuery: (nextQuery: string) => setFilters((f) => ({ ...f, query: nextQuery })),
    setAccessChannel: (nextChannel: AccessChannel | "all") =>
      setFilters((f) => ({ ...f, access_channel: nextChannel })),
    refresh,
  };
}
