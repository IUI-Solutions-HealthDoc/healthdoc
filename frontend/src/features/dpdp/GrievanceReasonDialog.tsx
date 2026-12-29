"use client";

import { useState } from "react";

import { Modal } from "@/components/ui/Modal";
import { useLocale } from "@/lib/i18n";

export type ReasonTarget = "resolved" | "escalated_dpb";

/** The text a grievance needs before it can be resolved or escalated. */
export function GrievanceReasonDialog({ number, target, busy, onClose, onSubmit }: {
  number: string;
  target: ReasonTarget;
  busy: boolean;
  onClose: () => void;
  onSubmit: (text: string) => void;
}) {
  const { t } = useLocale();
  const [text, setText] = useState("");
  const action = t(target === "resolved" ? "dpdp.grievance.action.resolved" : "dpdp.grievance.action.escalated_dpb");
  return (
    <Modal open onClose={onClose} title={`${action}: ${number}`} size="sm" keepOnOutsideClick disableClose={busy}>
      <form
        className="space-y-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) onSubmit(text.trim());
        }}
      >
        <label className="block space-y-1">
          <span>{t(target === "resolved" ? "dpdp.grievance.promptResolution" : "dpdp.grievance.promptEscalation")} *</span>
          <textarea
            className="min-h-24 w-full rounded-md border border-border px-3 py-2"
            maxLength={10000}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-md border border-border px-4 py-2">
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || !text.trim()}
            className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy ? t("common.saving") : action}
          </button>
        </div>
      </form>
    </Modal>
  );
}
