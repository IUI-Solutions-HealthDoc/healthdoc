"use client";

import { useEffect, useRef, useState } from "react";

import type { NowServing, QueueDisplayEvent, StreamStatus, TokenCalledPayload } from "./types";

const BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? "/api/v1";

/**
 * Subscribe to one department's queue display stream.
 *
 * Uses `EventSource` rather than the shared `api()` client on purpose: this is
 * an unauthenticated endpoint (with /public/availability), and `EventSource`
 * cannot send an Authorization header anyway. It also reconnects on its own,
 * which is exactly what a screen left running for a fortnight needs.
 *
 * Initial state comes from `GET /queue/display/{department_id}`, a public
 * snapshot with the same PII-free fields as the stream; after that the stream
 * carries each new call.
 */
export function useQueueStream(departmentId: string | null) {
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [serving, setServing] = useState<Record<string, NowServing>>({});
  const [receivedAny, setReceivedAny] = useState(false);
  const sourceRef = useRef<EventSource | null>(null);

  // Current state first, so a screen that was switched on or reloaded shows
  // the board straight away rather than waiting for the next call.
  useEffect(() => {
    if (!departmentId) return;
    let cancelled = false;
    fetch(`${BASE}/queue/display/${departmentId}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { data?: { items?: TokenCalledPayload[] }; items?: TokenCalledPayload[] } | null) => {
        if (cancelled || !body) return;
        const items = body.data?.items ?? body.items ?? [];
        if (items.length === 0) return;
        setReceivedAny(true);
        setServing((current) => {
          const next = { ...current };
          for (const item of items) {
            // A live call that arrived meanwhile is newer; keep it.
            if (!next[item.queue_id]) next[item.queue_id] = { ...item, received_at: Date.now() };
          }
          return next;
        });
      })
      .catch(() => {
        // The stream still works without the snapshot; the board says it is
        // showing calls from now on.
      });
    return () => {
      cancelled = true;
    };
  }, [departmentId]);

  useEffect(() => {
    if (!departmentId) return;

    const url = `${BASE}/queue/display/${departmentId}/stream`;
    const source = new EventSource(url);
    sourceRef.current = source;

    source.onopen = () => setStatus("live");

    source.onmessage = (event: MessageEvent<string>) => {
      // A malformed frame must not kill a wall screen nobody is watching.
      let parsed: QueueDisplayEvent;
      try {
        parsed = JSON.parse(event.data) as QueueDisplayEvent;
      } catch {
        console.warn("[queue-display] unparseable frame", event.data);
        return;
      }

      if (parsed.event_type !== "token_called" || !parsed.payload) return;

      setReceivedAny(true);
      setStatus("live");
      setServing((current) => ({
        ...current,
        // Keyed by queue, not department: an OPD floor runs several doctors at
        // once and each counter shows its own number.
        [parsed.payload.queue_id]: {
          ...parsed.payload,
          received_at: Date.now(),
        },
      }));
    };

    source.onerror = () => {
      // EventSource retries by itself; surface it rather than tearing down and
      // hand-rolling a backoff that would be worse.
      setStatus("reconnecting");
    };

    return () => {
      source.close();
      sourceRef.current = null;
    };
  }, [departmentId]);

  return { status, serving, receivedAny };
}
