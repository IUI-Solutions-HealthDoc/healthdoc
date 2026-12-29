"use client";

import { useEffect, useState } from "react";

import { DataTable, type DataTableColumn } from "@/components/tables/DataTable";
import { ErrorState } from "@/components/ui/AsyncState";
import { formatDateTime, getUserFacingError } from "@/lib/api";
import { formatQuantity } from "@/lib/format-quantity";
import { medicineWithStrength } from "@/lib/medicine-name";
import { useLocale } from "@/lib/i18n";
import { listDecidedSubstitutions } from "./api";
import type { DecidedSubstitution } from "./types";

const PAGE_SIZE = 10;

/** What the signed-in doctor approved or refused before, newest first. */
export function SubstitutionHistory({ reload }: { reload: number }) {
  const { t, locale } = useLocale();
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<DecidedSubstitution[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    listDecidedSubstitutions(PAGE_SIZE, page * PAGE_SIZE)
      .then((result) => {
        if (!live) return;
        setRows(result.items); setTotal(result.total); setError(null);
      })
      .catch((cause) => { if (live) setError(getUserFacingError(cause, t("doctor.pharmacyApprovals.historyFailed"))); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [page, reload, attempt, t]);

  const columns: DataTableColumn<DecidedSubstitution>[] = [
    { key: "decided_at", label: t("doctor.pharmacyApprovals.decidedOn"), render: (row) => formatDateTime(row.decided_at, undefined, locale) },
    { key: "patient", label: t("common.patient"), render: (row) => (
      <><p className="font-medium">{row.patient_full_name}</p><p className="text-xs text-muted-foreground">{row.uhid}</p></>
    ) },
    { key: "prescribed", label: t("pharmacy.col.prescribed"), render: (row) => row.prescribed_medicine_name },
    { key: "substitute", label: t("doctor.ui.requestedSubstitute"), render: (row) => (
      <><p>{medicineWithStrength(row.substitute_medicine_name, row.substitute_strength)}</p>
        {row.substitute_reason ? <p className="text-xs text-muted-foreground">{row.substitute_reason}</p> : null}</>
    ) },
    { key: "decision", label: t("doctor.pharmacyApprovals.decision"), render: (row) => row.decision === "approved"
      ? <><p className="font-medium text-success">{t("doctor.pharmacyApprovals.approved")}</p>
          <p className="text-xs text-muted-foreground">{t("doctor.pharmacyApprovals.quantityIssued", { quantity: formatQuantity(row.quantity_dispensed) })}</p></>
      : <><p className="font-medium text-danger">{t("doctor.pharmacyApprovals.rejected")}</p>
          <p className="text-xs text-muted-foreground">{row.rejection_reason}</p></> },
  ];

  return (
    <section className="space-y-3" aria-labelledby="substitution-history">
      <h2 id="substitution-history" className="text-lg font-semibold">{t("doctor.pharmacyApprovals.history")}</h2>
      {error ? <ErrorState message={error} onRetry={() => setAttempt((count) => count + 1)} /> : (
        <DataTable
          columns={columns}
          rows={rows}
          getRowId={(row) => row.item_id}
          loading={loading}
          emptyMessage={t("doctor.pharmacyApprovals.historyEmpty")}
          page={page}
          rowsPerPage={PAGE_SIZE}
          rowsPerPageOptions={[PAGE_SIZE]}
          totalCount={total}
          onPageChange={setPage}
        />
      )}
    </section>
  );
}
