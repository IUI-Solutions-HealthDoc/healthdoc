"use client";

/**
 * The patients in the department's beds, each with the chart the ward uses. A
 * head of department may stop a medicine there, and had no page to open a
 * chart from.
 */
import { useCallback, useEffect, useState } from "react";

import { PageHeading } from "@/components/common/PageHeading";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { getActiveAdmissions, type Admission } from "@/features/ipd/api/ipd";
import { AdmissionChartDrawer } from "@/features/ipd/components/AdmissionChartDrawer";
import { formatDateTime, getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";

export function DepartmentInpatients() {
  const { t, locale, localizeField } = useLocale();
  const [admissions, setAdmissions] = useState<Admission[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [chartId, setChartId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setAdmissions(await getActiveAdmissions());
    } catch (reason) {
      setError(getUserFacingError(reason, t("hodInpatients.loadFailed")));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <PageShell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeading titleKey="hodInpatients.title" subtitleKey="hodInpatients.subtitle" />
        <RefreshButton onClick={() => void load()} loading={loading} />
      </div>
      {error ? <p role="alert" className="rounded-md bg-danger-muted p-4 text-sm text-danger">{error}</p> : null}
      {admissions === null && !error ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
      {admissions !== null && admissions.length === 0 ? (
        <p className="surface-card p-5 text-sm text-muted-foreground">{t("hodInpatients.none")}</p>
      ) : null}
      {admissions && admissions.length > 0 ? (
        <div className="surface-card overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-3 font-medium">{t("hodInpatients.patient")}</th>
                <th className="px-4 py-3 font-medium">{t("hodInpatients.wardBed")}</th>
                <th className="px-4 py-3 font-medium">{t("hodInpatients.since")}</th>
                <th className="px-4 py-3"><span className="sr-only">{t("hodInpatients.openChart")}</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {admissions.map((row) => (
                <tr key={row.id}>
                  <td className="px-4 py-3">
                    <span className="font-medium">{row.patient_name || t("nurse.ward.unnamedPatient")}</span>
                    <span className="block text-xs text-muted-foreground">
                      {[row.patient_identifier, sexLabel(t, row.patient_sex), row.patient_age == null ? t("patient.ageUnknown") : t("patient.ageShort", { years: row.patient_age })].filter(Boolean).join(" · ")}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    {[row.ward_name ? localizeField(row.ward_name, row.ward_name_hi) : null, row.bed_number].filter(Boolean).join(" / ") || "—"}
                  </td>
                  <td className="px-4 py-3">{formatDateTime(row.admitted_at, undefined, locale)}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => setChartId(row.id)}
                      className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
                    >
                      {t("hodInpatients.openChart")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <AdmissionChartDrawer admissionId={chartId} open={chartId !== null} onClose={() => setChartId(null)} />
    </PageShell>
  );
}
