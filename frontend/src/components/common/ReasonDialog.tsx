"use client";

import { useState, type ReactNode } from "react";

import { Modal } from "@/components/ui/Modal";
import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { useRetryKey } from "@/lib/useRetryKey";

export interface ReasonDialogProps {
  title: string;
  /** What this does, read before it is confirmed. */
  children?: ReactNode;
  label: string;
  confirmLabel: string;
  /** Fewer characters than this can't be sent; the server also asks for real words. */
  minLength?: number;
  /** Rejects to keep the dialog open with the refusal shown. */
  onConfirm: (reason: string, idempotencyKey: string) => Promise<void>;
  onClose: () => void;
}

/** One action that has to carry a reason. Mount it to open it. */
export function ReasonDialog({
  title, children, label, confirmLabel, minLength = 3, onConfirm, onClose,
}: ReasonDialogProps) {
  const { t } = useLocale();
  const retryKey = useRetryKey();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = reason.trim();

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(text, retryKey.keyFor(text));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("reasonDialog.failed"));
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={title} size="sm" keepOnOutsideClick disableClose={busy}>
      <form
        className="space-y-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && text.length >= minLength) void confirm();
        }}
      >
        {children}
        <label className="block space-y-1">
          <span className="font-medium">{label} *</span>
          <textarea
            className="min-h-24 w-full rounded-md border border-border bg-background px-3 py-2 text-foreground"
            maxLength={500}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        {error ? <p role="alert" className="text-danger">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-md border border-border px-4 py-2">
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || text.length < minLength}
            className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy ? t("common.saving") : confirmLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
