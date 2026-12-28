"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { LogFilters, LogPage } from "../types";

/** Typing in the search box asks the server once the person pauses. */
const SEARCH_PAUSE_MS = 350;

/**
 * One of the audit screen's logs, read a page at a time.
 *
 * Filters and search run on the server, over the whole log. They used to
 * narrow only the rows already loaded, so an older entry could neither be
 * reached nor found.
 */
export function usePagedLog<Row, Filters extends LogFilters>(
  load: (filters: Filters) => Promise<LogPage<Row>>,
  initial: Filters,
  errorText: string,
) {
  const [filters, setFilters] = useState<Filters>(initial);
  const [settled, setSettled] = useState<Filters>(initial);
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    if (filters === settled) return;
    if ((filters.query ?? "") === (settled.query ?? "")) {
      setSettled(filters);
      return;
    }
    const timer = window.setTimeout(() => setSettled(filters), SEARCH_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [filters, settled]);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const page = await load(settled);
      if (request !== latest.current) return;
      setRows(page.items);
      setTotal(page.total);
    } catch (reason) {
      if (request !== latest.current) return;
      setRows([]);
      setTotal(0);
      setError(reason instanceof Error ? reason.message : errorText);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [load, settled, errorText]);

  useEffect(() => {
    // An impossible range has its message beside the dates; asking the server
    // would only empty the table.
    if (settled.from && settled.to && settled.from > settled.to) return;
    void refresh();
  }, [refresh, settled]);

  return {
    rows,
    total,
    loading,
    error,
    filters,
    /** Changing what is asked for starts again at the first page. */
    change: (next: Partial<Filters>) => setFilters((f) => ({ ...f, page: 1, ...next })),
    refresh,
  };
}
