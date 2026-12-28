"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { listBookableProviders } from "./api";
import type { BookableProvider } from "./types";

/**
 * Doctors rostered in a department on a date.
 *
 * Nothing is asked until both are chosen: with no department the desk was told
 * "no provider is rostered" before it had picked anything. A reply for an
 * earlier choice is dropped.
 */
export function useBookableProviders(serviceDate: string, departmentId: string) {
  const [providers, setProviders] = useState<BookableProvider[]>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!serviceDate || !departmentId) {
      setProviders([]);
      setFailed(false);
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    setFailed(false);
    listBookableProviders(serviceDate, departmentId)
      .then((res) => {
        if (current) setProviders(res.items ?? []);
      })
      .catch(() => {
        if (!current) return;
        setProviders([]);
        setFailed(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [serviceDate, departmentId, attempt]);

  const uniqueProviders = useMemo(
    () => Array.from(new Map(providers.map((p) => [p.staff_user_id, p])).values()),
    [providers],
  );
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { providers: uniqueProviders, failed, loading, retry };
}
