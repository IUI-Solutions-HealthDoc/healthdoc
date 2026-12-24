"use client";

import { useEffect, useState } from "react";

import { useLocale } from "@/lib/i18n";

/** NHA's wait before "Resend OTP" (CRT_ABHA_106 and every other OTP case). The
 *  server keeps the same count and answers 429 if the desk is early. */
export const RESEND_COOLDOWN_SECONDS = 60;

/**
 * What a refused resend says about the next one, or null for any other failure.
 * The server's count is the real one, so the screen takes its number over its own.
 */
export function resendRefusal(reason: unknown): { exhausted: boolean; waitSeconds: number } | null {
  const payload = (reason as { payload?: { code?: unknown; retry_after_seconds?: unknown } } | null)?.payload;
  if (payload?.code === "otp_resend_exhausted") return { exhausted: true, waitSeconds: 0 };
  if (payload?.code !== "otp_resend_too_soon") return null;
  const wait = payload.retry_after_seconds;
  return { exhausted: false, waitSeconds: typeof wait === "number" ? wait : RESEND_COOLDOWN_SECONDS };
}

interface Props {
  remaining: number;
  /** Epoch milliseconds. Render with `key={availableAt}` so a new OTP starts a
   *  new countdown rather than finishing the old one. */
  availableAt: number;
  busy: boolean;
  onResend: () => void;
}

export function OtpResend({ remaining, availableAt, busy, onResend }: Props) {
  const { t } = useLocale();
  const [now, setNow] = useState(() => Date.now());
  const wait = Math.max(0, Math.ceil((availableAt - now) / 1000));
  const waiting = wait > 0;

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  if (remaining <= 0) {
    return <p role="status" className="text-xs text-muted-foreground">{t("receptionist.ui.noMoreOtpResendsForThis")}</p>;
  }
  return (
    <p className="text-xs text-muted-foreground">
      <button type="button" disabled={busy || waiting} onClick={onResend} className="underline disabled:no-underline disabled:opacity-60">
        {waiting
          ? t("receptionist.msg.resendOtpInResendwaitsecondsS", { resendWaitSeconds: wait })
          : t("receptionist.msg.resendOtpResendsremainingLeft", { resendsRemaining: remaining })}
      </button>
    </p>
  );
}
