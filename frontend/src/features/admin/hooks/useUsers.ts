"use client";

import { useCallback, useEffect, useState } from "react";

import { listUsers } from "../api";
import type { User, UserListFilters } from "../types";
import { translate } from "@/lib/i18n";

export function useUsers(initial: UserListFilters = {}) {
  const [filters, setFilters] = useState<UserListFilters>({
    query: "",
    is_active: null,
    page: 1,
    page_size: 50,
    ...initial,
  });
  const [debouncedQuery, setDebouncedQuery] = useState(() => (initial.query ?? "").trim());
  const [users, setUsers] = useState<User[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Debounce and trim search input so typing does not fire a network request
  // per keystroke and whitespace-only edits never trigger redundant refetches.
  useEffect(() => {
    const trimmed = (filters.query ?? "").trim();
    if (trimmed === debouncedQuery) return;
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 300);
    return () => window.clearTimeout(timer);
  }, [filters.query, debouncedQuery]);

  const { is_active, page, page_size } = filters;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listUsers({
        query: debouncedQuery || undefined,
        is_active,
        page,
        page_size,
      });
      setUsers(res.items);
      // BE omits total — fall back to page length when unknown
      setTotal(res.total ?? res.items.length);
    } catch (e) {
      setError(e instanceof Error ? e.message : translate("admin.msg.failedToLoadUsers"));
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, is_active, page, page_size]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return {
    users,
    total,
    loading,
    error,
    filters,
    setQuery: (query: string) => setFilters((f) => ({ ...f, query, page: 1 })),
    setActiveFilter: (nextActive: boolean | null) =>
      setFilters((f) => ({ ...f, is_active: nextActive, page: 1 })),
    refresh,
  };
}
