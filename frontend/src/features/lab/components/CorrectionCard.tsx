"use client";

import { useState } from "react";

import { ReasonDialog } from "@/components/common/ReasonDialog";
import { formatDateTime, getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { useRetryKey } from "@/lib/useRetryKey";

import { approveLabCorrection, rejectLabCorrection } from "../api";
import type { LabCorrection } from "../types";
import { ResultTable } from "./ResultTable";

/**
 * One change to a released result, with the released and the new values side by
 * side for the person who signs it. The released result stands until then.
 */
export function CorrectionCard({ correction, showOrder = false, onDecided }: {
  correction: LabCorrection;
  /** Name the patient and test, where the card doesn't sit inside their order. */
  showOrder?: boolean;
  onDecided: (outcome: "approved" | "rejected") => void;
}) {
  const { t, locale } = useLocale();
  const retryKey = useRetryKey();
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      await approveLabCorrection(correction.id, retryKey.keyFor(correction.id));
      onDecided("approved");
    } catch (reason) {
      setError(getUserFacingError(reason, t("reasonDialog.failed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3 rounded-md border border-warning bg-card p-4 text-sm">
      <div>
        <h3 className="font-semibold text-warning">{t("labCorrection.waiting")}</h3>
        {showOrder ? (
          <p className="font-medium">
            {[
              correction.patient_name
                ? `${correction.patient_name}${correction.patient_uhid ? ` (${correction.patient_uhid})` : ""}`
                : null,
              correction.test_name,
              correction.accession_number,
            ].filter(Boolean).join(" · ")}
          </p>
        ) : null}
        <p className="text-muted-foreground">
          {t("labCorrection.requestedBy", {
            name: correction.requested_by_name || "—", when: formatDateTime(correction.requested_at, undefined, locale),
          })}
        </p>
        <p><span className="font-medium">{t("labCorrection.reason")}:</span> {correction.amendment_reason}</p>
      </div>

      {correction.proposed_data ? (
        <div className="grid gap-4 xl:grid-cols-2">
          <div className="min-w-0">
            <h4 className="text-xs font-semibold uppercase text-muted-foreground">{t("labCorrection.releasedValues")}</h4>
            <ResultTable data={correction.released_data ?? {}} />
          </div>
          <div className="min-w-0">
            <h4 className="text-xs font-semibold uppercase text-muted-foreground">{t("labCorrection.newValues")}</h4>
            <ResultTable data={correction.proposed_data} />
          </div>
        </div>
      ) : null}
      {correction.remarks ? <p>{t("lab.ui.remarksRemarks", { remarks: correction.remarks })}</p> : null}

      {correction.can_approve ? null : (
        <p className="rounded-md bg-warning-muted p-3">
          {t(correction.approver_exists ? "labCorrection.needsSecondPerson" : "labCorrection.noApprover")}
        </p>
      )}
      {error ? <p role="alert" className="text-danger">{error}</p> : null}

      <div className="flex flex-wrap gap-2">
        {correction.can_approve ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void approve()}
            className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy ? t("common.saving") : t("labCorrection.approve")}
          </button>
        ) : null}
        {correction.can_reject ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => setRejecting(true)}
            className="rounded-md border border-border px-4 py-2 disabled:opacity-50"
          >
            {t(correction.can_approve ? "labCorrection.reject" : "labCorrection.withdraw")}
          </button>
        ) : null}
      </div>

      {rejecting ? (
        <ReasonDialog
          title={t(correction.can_approve ? "labCorrection.rejectTitle" : "labCorrection.withdrawTitle")}
          label={t("labCorrection.rejectReason")}
          confirmLabel={t(correction.can_approve ? "labCorrection.reject" : "labCorrection.withdraw")}
          onClose={() => setRejecting(false)}
          onConfirm={async (reason, key) => {
            await rejectLabCorrection(correction.id, reason, key);
            setRejecting(false);
            onDecided("rejected");
          }}
        >
          <p className="text-muted-foreground">{t("labCorrection.rejectExplain")}</p>
        </ReasonDialog>
      ) : null}
    </section>
  );
}
