"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  BoardHeading,
  NowServing,
  QueueDisplayEvent,
  StreamStatus,
  TokenCalledPayload,
  WaitingQueueSummary,
} from "./types";

const BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? "/api/v1";

/** Wait before opening a closed stream again: 2 s, doubling, at most 30 s. */
const REOPEN_FIRST_MS = 2_000;
const REOPEN_MAX_MS = 30_000;

interface SnapshotRoot extends Partial<BoardHeading> {
  items?: TokenCalledPayload[];
  waiting_by_queue?: WaitingQueueSummary[];
}
type SnapshotBody = SnapshotRoot & { data?: SnapshotRoot };

/**
 * Subscribe to one department's token-only waiting-room display stream.
 *
 * Loads the current snapshot immediately on open and after every reconnect so
 * a reloaded or rebooted TV never stays blank when counters are active.
 *
 * Nobody stands next to a wall screen to reload it, so it has to recover alone:
 * EventSource gives up for good when the server answers with an error page (a
 * restart, a 502), and an older snapshot arriving late must not wipe a call
 * that came after it. Both left the board blank (QA 25 Dec 2026).
 */
export function useQueueStream(departmentId: string | null) {
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [serving, setServing] = useState<Record<string, NowServing>>({});
  const [waitingByQueue, setWaitingByQueue] = useState<WaitingQueueSummary[]>([]);
  const [heading, setHeading] = useState<BoardHeading | null>(null);
  const [lastCallToken, setLastCallToken] = useState<string | null>(null);
  const snapshotRef = useRef(0);

  const loadSnapshot = useCallback(async () => {
    if (!departmentId) return;
    const request = ++snapshotRef.current;
    try {
      const res = await fetch(`${BASE}/queue/display/${departmentId}`, { cache: "no-store" });
      if (!res.ok || request !== snapshotRef.current) return;
      const body = (await res.json()) as SnapshotBody | null;
      if (!body || request !== snapshotRef.current) return;
      const root = body.data ?? body;
      setHeading({
        hospital_name: root.hospital_name ?? null,
        hospital_name_hi: root.hospital_name_hi ?? null,
        timezone: root.timezone ?? null,
        department_name: root.department_name ?? null,
        department_name_hi: root.department_name_hi ?? null,
      });
      if (Array.isArray(root.waiting_by_queue)) setWaitingByQueue(root.waiting_by_queue);
      const items = root.items ?? [];
      setServing((current) => {
        const next: Record<string, NowServing> = {};
        for (const item of items) {
          if (!item.token_display) continue;
          const prev = current[item.queue_id];
          next[item.queue_id] = {
            ...item,
            token_display: item.token_display,
            now_serving: item.now_serving ?? item.token_display,
            received_at: prev && prev.token_display === item.token_display ? prev.received_at : Date.now(),
          };
        }
        return next;
      });
    } catch {
      // Stream remains active and will refresh once connectivity returns.
    }
  }, [departmentId]);

  useEffect(() => {
    if (!departmentId) return;
    const requests = snapshotRef;
    void loadSnapshot();
    // Light periodic refresh (every 30s) keeps waiting counts / next-up token
    // numbers accurate as reception issues new tokens between doctor calls.
    const timer = window.setInterval(() => {
      void loadSnapshot();
    }, 30_000);
    return () => {
      requests.current++;
      window.clearInterval(timer);
    };
  }, [departmentId, loadSnapshot]);

  useEffect(() => {
    if (!departmentId) return;

    const url = `${BASE}/queue/display/${departmentId}/stream`;
    let source: EventSource;
    let reopenTimer: number | undefined;
    let wait = REOPEN_FIRST_MS;
    let missedCalls = false;

    const onOpen = () => {
      setStatus("live");
      wait = REOPEN_FIRST_MS;
      if (missedCalls) {
        missedCalls = false;
        void loadSnapshot();
      }
    };

    const onMessage = (event: MessageEvent<string>) => {
      let parsed: QueueDisplayEvent;
      try {
        parsed = JSON.parse(event.data) as QueueDisplayEvent;
      } catch {
        console.warn("[queue-display] unparseable frame", event.data);
        return;
      }

      if (!parsed.payload) return;

      if (parsed.event_type === "queue_idle") {
        setStatus("live");
        setServing((current) => {
          const next = { ...current };
          delete next[parsed.payload.queue_id];
          return next;
        });
        void loadSnapshot();
        return;
      }

      if (parsed.event_type !== "token_called" || !parsed.payload.token_display) return;

      const tokenDisplay = parsed.payload.token_display;
      setStatus("live");
      setLastCallToken(`${parsed.payload.queue_id}:${tokenDisplay}:${Date.now()}`);
      setServing((current) => ({
        ...current,
        [parsed.payload.queue_id]: {
          ...parsed.payload,
          token_display: tokenDisplay,
          now_serving: parsed.payload.now_serving ?? tokenDisplay,
          received_at: Date.now(),
        },
      }));
      void loadSnapshot();
    };

    const connect = () => {
      const current = new EventSource(url);
      source = current;
      current.onopen = onOpen;
      current.onmessage = onMessage;
      current.onerror = () => {
        missedCalls = true;
        setStatus("reconnecting");
        // The browser retries a dropped connection itself. A refused one it
        // closes and never opens again.
        if (current.readyState !== EventSource.CLOSED) return;
        window.clearTimeout(reopenTimer);
        reopenTimer = window.setTimeout(connect, wait);
        wait = Math.min(wait * 2, REOPEN_MAX_MS);
      };
    };
    connect();

    return () => {
      window.clearTimeout(reopenTimer);
      source.close();
    };
  }, [departmentId, loadSnapshot]);

  return {
    status,
    serving,
    waitingByQueue,
    heading,
    lastCallToken,
  };
}
