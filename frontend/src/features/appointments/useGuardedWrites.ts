"use client";

import { useRef, useState } from "react";

import { createRetryKeys } from "./deskLogic";

/**
 * Sends each action once. The key stays the same while the details do, so a
 * retry after a lost reply replays the first result, and a ref stops a second
 * click that lands before React has drawn the disabled button.
 */
export function useGuardedWrites() {
  const keys = useRef<ReturnType<typeof createRetryKeys> | null>(null);
  const inFlight = useRef(new Set<string>());
  const [busyScopes, setBusyScopes] = useState<Set<string>>(() => new Set());

  /** Undefined when the same action is already on its way. */
  async function run<T>(scope: string, payload: unknown, send: (key: string) => Promise<T>): Promise<T | undefined> {
    if (inFlight.current.has(scope)) return undefined;
    keys.current ??= createRetryKeys();
    inFlight.current.add(scope);
    setBusyScopes((prev) => new Set(prev).add(scope));
    try {
      const result = await send(keys.current.keyFor(scope, payload));
      keys.current.settle(scope);
      return result;
    } finally {
      inFlight.current.delete(scope);
      setBusyScopes((prev) => {
        const next = new Set(prev);
        next.delete(scope);
        return next;
      });
    }
  }

  return { run, isBusy: (scope: string) => busyScopes.has(scope) };
}
