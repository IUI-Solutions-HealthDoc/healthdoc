"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, newIdempotencyKey } from "@/lib/api";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { translate } from "@/lib/i18n";

/** One mounted editor/action. Never persist clinical drafts in browser storage. */
export function useClinicalWrite() {
  const attempt = useRef<{ key: string; body: string } | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  const [retryPending, setRetryPending] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function run<Payload, Result>(payload: Payload, send: (body: Payload, key: string) => Promise<Result>): Promise<Result> {
    if (!mounted.current || busy.current) throw new Error(translate("common.msg.aSaveIsAlreadyInProgress"));
    const body = JSON.stringify(payload);
    if (attempt.current && attempt.current.body !== body)
      throw new Error(translate("common.msg.retryTheUnchangedSaveBeforeEditing"));
    attempt.current ??= { key: newIdempotencyKey(), body };
    const current = attempt.current;
    busy.current = true;
    try {
      const result = await send(JSON.parse(current.body) as Payload, current.key);
      attempt.current = null;
      if (mounted.current) setRetryPending(false);
      return result;
    } catch (error) {
      // Only explicit pre-write refusals allow a new draft/key. Network errors,
      // proxy failures, malformed success bodies and 409 ambiguity keep the key.
      // A 409 that names its reason ("this dose is already recorded") rolled
      // back; only the idempotency ones leave the first save's outcome open.
      const reason = error instanceof ApiError ? apiErrorCode(error.payload) : null;
      const refused = error instanceof ApiError && (
        [400, 401, 403, 404, 422].includes(error.code) ||
        (error.code === 409 && Boolean(reason) && !reason!.startsWith("idempotency_key"))
      );
      if (refused) attempt.current = null;
      if (mounted.current) setRetryPending(!refused);
      if (!refused)
        throw new Error(translate("common.msg.saveOutcomeIsNotConfirmedKeep"));
      throw error;
    } finally {
      busy.current = false;
    }
  }
  return {
    run,
    retryPending,
    isCurrent: () => mounted.current,
    /** True while a write is in flight or awaiting an unchanged retry; safe to read
     *  from asynchronous callbacks because it does not wait for a render. */
    isPending: () => attempt.current !== null,
  };
}
