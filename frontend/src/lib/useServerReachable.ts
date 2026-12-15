"use client";

import { useEffect, useState } from "react";

import { api } from "@/lib/api";

const PROBE_MS = 30_000;

/**
 * Whether the browser can reach the API right now.
 *
 * The top bar said "Clinical System Online" as fixed text, so it stayed green
 * with the network unplugged while every screen failed to load (QA Dec 2026).
 * This follows the browser's online/offline events and probes the health route
 * every 30 s, so a dead server reads as offline too. The probe goes through
 * `api()` so it carries the session's bearer like every other /api/v1 call
 * (the dashboard smoke gate refuses unauthenticated calls from a signed-in
 * page); the route itself does not need one.
 */
export function useServerReachable(): boolean {
  const [reachable, setReachable] = useState(true);

  useEffect(() => {
    let alive = true;
    const probe = async () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        if (alive) setReachable(false);
        return;
      }
      try {
        await api<unknown>("/health", { cache: "no-store" });
        if (alive) setReachable(true);
      } catch {
        if (alive) setReachable(false);
      }
    };
    const offline = () => setReachable(false);
    const online = () => void probe();
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    void probe();
    const timer = window.setInterval(() => void probe(), PROBE_MS);
    return () => {
      alive = false;
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
      window.clearInterval(timer);
    };
  }, []);

  return reachable;
}
