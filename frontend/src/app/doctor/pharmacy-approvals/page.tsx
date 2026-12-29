"use client";

import { useCallback, useEffect, useState } from "react";

import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { PageHeading } from "@/components/common/PageHeading";
import { RefreshButton } from "@/components/common/RefreshButton";
import { SubstitutionHistory } from "@/features/pharmacy/SubstitutionHistory";
import { useLocale, translate } from "@/lib/i18n";
import {
  decideSubstitution,
  listPendingSubstitutions,
} from "@/features/pharmacy/api";
import type { PendingSubstitution } from "@/features/pharmacy/types";
import { ApiError, formatDateTime } from "@/lib/api";
import { formatQuantity } from "@/lib/format-quantity";
import { medicineWithStrength } from "@/lib/medicine-name";

function Approvals() {
  const { t } = useLocale();
  const [items, setItems] = useState<PendingSubstitution[] | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  /** Changes when the history below has to be read again. */
  const [decisions, setDecisions] = useState(0);

  const load = useCallback(async () => {
    try {
      const response = await listPendingSubstitutions();
      setItems(response.items);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("doctor.pharmacyApprovals.errLoad"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function decide(item: PendingSubstitution, approved: boolean) {
    const rejectionReason = reasons[item.item_id]?.trim();
    if (!approved && !rejectionReason) {
      setError(translate("doctor.msg.enterARejectionReasonBeforeRejecting"));
      return;
    }
    setBusyId(item.item_id);
    setError(null);
    setMessage(null);
    try {
      const result = await decideSubstitution(item.item_id, approved, rejectionReason);
      setItems((current) => current?.filter((entry) => entry.item_id !== item.item_id) ?? []);
      setDecisions((count) => count + 1);
      setMessage(
        approved
          ? translate("doctor.msg.approvedSubstituteMedicineNameQuantityDispensed", undefined, { substitute_medicine_name: item.substitute_medicine_name, quantity_dispensed: formatQuantity(result.quantity_dispensed) })
          : translate("doctor.msg.rejectedSubstitutionForPatientFullName", undefined, { patient_full_name: item.patient_full_name }),
      );
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("doctor.msg.decisionCouldNotBeSaved"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeading titleKey="doctor.pharmacyApprovalsTitle" subtitleKey="doctor.pharmacyApprovals.subtitle" />
        <RefreshButton onClick={() => { void load(); setDecisions((count) => count + 1); }} />
      </div>

      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">
          {message}
        </p>
      ) : null}

      {items === null && !error ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : null}
      {items?.length === 0 ? (
        <section className="surface-card p-6 text-sm text-muted-foreground">
          {t("doctor.pharmacyApprovals.noPending")}
        </section>
      ) : null}

      <div className="space-y-4">
        {items?.map((item) => (
          <article key={item.item_id} className="surface-card space-y-4 p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="font-medium">{item.patient_full_name}</h2>
                <p className="text-sm text-muted-foreground">{t("doctor.ui.patientIdRequestedRequestedAt", { patient_id: item.uhid ?? item.patient_id, requested_at: formatDateTime(item.requested_at) })}</p>
              </div>
              <span className="rounded-full bg-warning-muted px-3 py-1 text-xs font-medium text-warning">{t("doctor.ui.pendingQuantityQuantityRequested", { quantity_requested: formatQuantity(item.quantity_requested) })}</span>
            </div>

            <dl className="grid gap-3 text-sm md:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">{t("pharmacy.col.prescribed")}</dt>
                <dd className="font-medium">{item.prescribed_medicine_name}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t("doctor.ui.requestedSubstitute")}</dt>
                <dd className="font-medium">
                  {medicineWithStrength(item.substitute_medicine_name, item.substitute_strength)}
                  {item.substitute_form ? ` · ${item.substitute_form}` : ""}
                </dd>
              </div>
              <div className="md:col-span-2">
                <dt className="text-muted-foreground">{t("doctor.ui.pharmacistReason")}</dt>
                <dd>{item.substitute_reason}</dd>
              </div>
            </dl>

            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t("doctor.ui.rejectionReasonRequiredOnlyToReject")}</span>
              <textarea
                className="min-h-20 w-full rounded-md border border-border px-3 py-2"
                value={reasons[item.item_id] ?? ""}
                onChange={(event) =>
                  setReasons((current) => ({ ...current, [item.item_id]: event.target.value }))
                }
              />
            </label>

            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                disabled={busyId === item.item_id}
                onClick={() => void decide(item, true)}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              >
                {busyId === item.item_id ? t("forms.saving") : t("doctor.ui.approveAndIssueStock")}
              </button>
              <button
                type="button"
                disabled={busyId === item.item_id}
                onClick={() => void decide(item, false)}
                className="rounded-md border border-danger px-4 py-2 text-sm font-medium text-danger disabled:opacity-50"
              >{t("common.reject")}</button>
            </div>
          </article>
        ))}
      </div>

      <SubstitutionHistory reload={decisions} />
    </div>
  );
}

export default function Page() {
  return (
    <ModuleCapabilityGate module="pharmacy">
      <Approvals />
    </ModuleCapabilityGate>
  );
}
