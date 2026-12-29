"use client";

import { INCIDENT_STATUS_LABELS } from "@/features/nurse/constants";
import { INCIDENT_TYPES, SEVERITIES } from "@/features/nurse/components/IncidentReportForm/constants";
import type { ClinicalIncident } from "@/features/nurse/types";
import { formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

type Props = {
  incidents: ClinicalIncident[];
  loading?: boolean;
  error?: string | null;
};

const label = (options: { value: string; label: string }[], value: string) =>
  options.find((option) => option.value === value)?.label ?? value.replaceAll("_", " ");

export function IncidentListPanel({ incidents, loading, error }: Props) {
  const { t, locale } = useLocale();
  if (loading) {
    return (
      <div className="surface-card p-5 text-sm text-muted-foreground">
        {t("nurse.loadingIncidents")}
      </div>
    );
  }

  if (error) {
    return (
      <p role="alert" className="rounded-md bg-danger-muted p-4 text-sm text-danger">
        {error}
      </p>
    );
  }

  if (incidents.length === 0) {
    return (
      <div className="surface-card p-5 text-sm text-muted-foreground">{t("nurse.ui.noClinicalIncidentsFiledForThis")}</div>
    );
  }

  return (
    <div className="surface-card overflow-hidden">
      <div className="border-b border-border px-5 py-3">
        <h3 className="font-semibold">{t("nurse.ui.filedIncidents")}</h3>
        <p className="text-xs text-muted-foreground">{t("nurse.ui.incidentsHeadReviews")}</p>
      </div>
      <ul className="divide-y divide-border">
        {incidents.map((row) => (
          <li key={row.id} className="space-y-1 px-5 py-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>{label(INCIDENT_TYPES, row.incident_type)}</strong>
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs">
                {INCIDENT_STATUS_LABELS[row.status] ?? row.status}
              </span>
            </div>
            <p className="text-muted-foreground">
              {label(SEVERITIES, row.severity)} · {formatDateTime(row.occurred_at, undefined, locale)}
            </p>
            <p>{row.description}</p>
            <p className="text-xs text-muted-foreground">{t("nurse.ui.actionImmediateActionReporterReportedBy", { immediate_action: row.immediate_action, reported_by: row.reported_by_name ?? t("mch.sex.unknown") })}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
