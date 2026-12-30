"use client";

import { RefreshButton } from "@/components/common/RefreshButton";
import { toast } from "@/components/ui/toast";
import { useLocale } from "@/lib/i18n";

import type { LabCorrection } from "../types";
import { CorrectionCard } from "./CorrectionCard";

/** Every change to a released result that still needs its second person. */
export function CorrectionsPanel({ corrections, error, loading, onReload }: {
  corrections: LabCorrection[] | null;
  error: string | null;
  loading: boolean;
  onReload: () => void;
}) {
  const { t } = useLocale();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t("labCorrection.panelHint")}</p>
        <RefreshButton onClick={onReload} loading={loading} />
      </div>
      {error ? <p role="alert" className="rounded-md bg-danger-muted p-4 text-sm text-danger">{error}</p> : null}
      {corrections === null && !error ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
      {corrections?.length === 0 ? (
        <p className="surface-card p-5 text-sm text-muted-foreground">{t("labCorrection.none")}</p>
      ) : null}
      {corrections?.map((correction) => (
        <CorrectionCard
          key={correction.id}
          correction={correction}
          showOrder
          onDecided={(outcome) => {
            toast.success(t(outcome === "approved" ? "labCorrection.approved" : "labCorrection.rejected"));
            onReload();
          }}
        />
      ))}
    </div>
  );
}
