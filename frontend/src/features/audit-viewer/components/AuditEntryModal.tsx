"use client";

import { useEffect, type ReactNode } from "react";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";

import { Modal } from "@/components/ui/Modal";
import { toast } from "@/components/ui/toast";
import { useLocale } from "@/lib/i18n";
import { formatDateTime, formatJson, resourceLabel, truncateHash } from "../lib/formatters";
import type { AuditLog } from "../types";
import { AuditActionChip } from "./AuditActionChip";
import { SealMark } from "./SealMark";

type Props = {
  entry: AuditLog | null;
  onClose: () => void;
  /** Absent at the first or last entry of the page. */
  onPrevious?: () => void;
  onNext?: () => void;
};

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-semibold text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm">{children}</dd>
    </div>
  );
}

function Values({ label, value }: { label: string; value: unknown }) {
  const { t } = useLocale();
  return (
    <div className="min-w-0">
      <h4 className="mb-1 text-xs font-semibold text-muted-foreground">{label}</h4>
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-xs">
        {value == null ? t("audit.detail.nothing") : formatJson(value)}
      </pre>
    </div>
  );
}

export function AuditEntryModal({ entry, onClose, onPrevious, onNext }: Props) {
  const { t, locale } = useLocale();

  useEffect(() => {
    if (!entry) return;
    const move = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") onPrevious?.();
      if (event.key === "ArrowRight") onNext?.();
    };
    window.addEventListener("keydown", move);
    return () => window.removeEventListener("keydown", move);
  }, [entry, onPrevious, onNext]);

  if (!entry) return null;

  const copyHash = async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      toast.success(t("audit.detail.copied"));
    } catch {
      toast.error(t("audit.detail.copyFailed"));
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={`${resourceLabel(entry.resource_type)} · ${formatDateTime(entry.created_at, locale)}`}
      actions={
        <Stack direction="row" sx={{ width: "100%", justifyContent: "space-between", alignItems: "center", gap: 1 }}>
          <Button variant="outlined" disabled={!onPrevious} onClick={onPrevious} sx={{ textTransform: "none" }}>
            {t("audit.detail.previous")}
          </Button>
          <span className="hidden text-xs text-muted-foreground sm:inline">{t("audit.detail.keys")}</span>
          <Button variant="outlined" disabled={!onNext} onClick={onNext} sx={{ textTransform: "none" }}>
            {t("audit.detail.next")}
          </Button>
        </Stack>
      }
    >
      <dl className="grid gap-4 sm:grid-cols-2">
        <Field label={t("consent.user")}>
          {entry.user_display ?? entry.user_id ?? "—"}
          {entry.role ? <span className="text-muted-foreground"> · {resourceLabel(entry.role)}</span> : null}
        </Field>
        <Field label={t("audit.list.action")}><AuditActionChip action={entry.action} /></Field>
        <Field label={t("common.patient")}>{entry.patient_uhid ?? entry.patient_display ?? "—"}</Field>
        <Field label={t("audit.detail.changedRecord")}>
          <span className="font-mono text-xs">{entry.resource_id ?? "—"}</span>
        </Field>
        <Field label={t("audit.col.recordId")}><span className="font-mono text-xs">{entry.id}</span></Field>
        <Field label={t("audit.col.seal")}>
          <span className="inline-flex flex-wrap items-center gap-2">
            <SealMark sealed={Boolean(entry.entry_hash)} />
            {entry.entry_hash ? (
              <button
                type="button"
                className="font-mono text-xs underline underline-offset-2"
                title={t("audit.detail.copy")}
                onClick={() => void copyHash(entry.entry_hash!)}
              >
                {truncateHash(entry.entry_hash)}
              </button>
            ) : (
              <span className="text-xs text-muted-foreground">{t("audit.seal.within")}</span>
            )}
          </span>
        </Field>
      </dl>
      <p className="my-4 text-xs text-muted-foreground">{t("audit.ui.theTrailListCarriesWhoWhat")}</p>
      <div className="grid gap-4 md:grid-cols-2">
        <Values label={t("audit.ui.oldValue")} value={entry.old_value} />
        <Values label={t("audit.ui.newValue")} value={entry.new_value} />
      </div>
    </Modal>
  );
}
