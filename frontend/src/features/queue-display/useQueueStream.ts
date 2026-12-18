"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  NowServing,
  QueueDisplayEvent,
  StreamStatus,
  TokenCalledPayload,
  WaitingQueueSummary,
} from "./types";

const BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? "/api/v1";

interface SnapshotBody {
  data?: {
    items?: TokenCalledPayload[];
    department_name?: string | null;
    department_name_hi?: string | null;
    waiting_by_queue?: WaitingQueueSummary[];
  };
  items?: TokenCalledPayload[];
  department_name?: string | null;
  department_name_hi?: string | null;
  waiting_by_queue?: WaitingQueueSummary[];
}

/**
 * Subscribe to one department's token-only waiting-room display stream.
 *
 * Loads the current snapshot immediately on open and after every reconnect so
 * a reloaded or rebooted TV never stays blank when counters are active.
 */
export function useQueueStream(departmentId: string | null) {
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [serving, setServing] = useState<Record<string, NowServing>>({});
  const [waitingByQueue, setWaitingByQueue] = useState<WaitingQueueSummary[]>([]);
  const [departmentName, setDepartmentName] = useState<string | null>(null);
  const [departmentNameHi, setDepartmentNameHi] = useState<string | null>(null);
  const [receivedAny, setReceivedAny] = useState(false);
  const [lastCallToken, setLastCallToken] = useState<string | null>(null);
  const sourceRef = useRef<EventSource | null>(null);
  const hadErrorRef = useRef(false);

  const loadSnapshot = useCallback(async (signal?: { cancelled: boolean }) => {
    if (!departmentId) return;
    try {
      const res = await fetch(`${BASE}/queue/display/${departmentId}`, { cache: "no-store" });
      if (!res.ok || signal?.cancelled) return;
      const body = (await res.json()) as SnapshotBody | null;
      if (!body || signal?.cancelled) return;
      const root = body.data ?? body;
      if (root.department_name !== undefined) setDepartmentName(root.department_name ?? null);
      if (root.department_name_hi !== undefined) setDepartmentNameHi(root.department_name_hi ?? null);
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
      if (items.length > 0 || (root.waiting_by_queue?.length ?? 0) > 0) {
        setReceivedAny(true);
      }
    } catch {
      // Stream remains active and will refresh once connectivity returns.
    }
  }, [departmentId]);

  useEffect(() => {
    if (!departmentId) return;
    const signal = { cancelled: false };
    void loadSnapshot(signal);
    // Light periodic refresh (every 30s) keeps waiting counts / next-up token
    // numbers accurate as reception issues new tokens between doctor calls.
    const timer = window.setInterval(() => {
      void loadSnapshot(signal);
    }, 30_000);
    return () => {
      signal.cancelled = true;
      window.clearInterval(timer);
    };
  }, [departmentId, loadSnapshot]);

  useEffect(() => {
    if (!departmentId) return;

    const url = `${BASE}/queue/display/${departmentId}/stream`;
    const source = new EventSource(url);
    sourceRef.current = source;

    source.onopen = () => {
      setStatus("live");
      if (hadErrorRef.current) {
        hadErrorRef.current = false;
        void loadSnapshot();
      }
    };

    source.onmessage = (event: MessageEvent<string>) => {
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
      setReceivedAny(true);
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

    source.onerror = () => {
      hadErrorRef.current = true;
      setStatus("reconnecting");
    };

    return () => {
      source.close();
      sourceRef.current = null;
    };
  }, [departmentId, loadSnapshot]);

  return {
    status,
    serving,
    waitingByQueue,
    departmentName,
    departmentNameHi,
    receivedAny,
    lastCallToken,
  };
}
