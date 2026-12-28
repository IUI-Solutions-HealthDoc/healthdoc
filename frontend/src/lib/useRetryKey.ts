"use client";

import { useMemo, useRef } from "react";
import { newIdempotencyKey } from "@/lib/api";

/**
 * The Idempotency-Key for one form.
 *
 * Sending the same details again must reuse the key, so that a retry after a
 * lost reply cannot save twice. Changed details need a new key: the server
 * refuses a key it has already seen with a different body, and a key made once
 * per form left the user stuck after correcting a mistake.
 */
export function useRetryKey() {
  const last = useRef<{ key: string; body: string } | null>(null);
  return useMemo(
    () => ({
      keyFor(payload: unknown): string {
        const body = JSON.stringify(payload);
        if (last.current?.body !== body) last.current = { key: newIdempotencyKey(), body };
        return last.current.key;
      },
      /** After a confirmed save: the next one is a new action, even if it looks the same. */
      saved() {
        last.current = null;
      },
    }),
    [],
  );
}
