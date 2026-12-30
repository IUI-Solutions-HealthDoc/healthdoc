"use client";

/**
 * The incident register, where the head of department (or the admin) reads what
 * was reported and writes down the cause and what was changed. Nurses report
 * and see incidents on the ward dashboard; nobody could review one before
 * this, although the server has long had the step.
 */
import { useCallback, useEffect, useState } from "react";

import { PageHeading } from "@/components/common/PageHeading";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { Modal } from "@/components/ui/Modal";
import { toast } from "@/components/ui/toast";
import { listIncidents, reviewIncident } from "@/features/nurse/api/nursing";
import {
  incidentLabel, INCIDENT_TYPES, SEVERITIES,
} from "@/features/nurse/components/IncidentReportForm/constants";
import { INCIDENT_STATUS_LABELS } from "@/features/nurse/constants";
import type { ClinicalIncident, ClinicalIncidentStatus } from "@/features/nurse/types";
import { formatDateTime, getUserFacingError } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

type Show = "open" | "closed" | "all";
const SHOW: [Show, MessageKey][] = [
  ["open", "incidentReview.showOpen"],
  ["closed", "incidentReview.showClosed"],
  ["all", "incidentReview.showAll"],
];

const NEXT: ClinicalIncidentStatus[] = ["under_review", "action_taken", "closed"];

const SEVERITY_TONE: Record<string, string> = {
  moderate: "bg-warning-muted text-warning",
  severe: "bg-danger-muted text-danger",
  death: "bg-danger-muted text-danger",
};

export function IncidentReview() {
  const { t, locale, localizeField } = useLocale();
  const [incidents, setIncidents] = useState<ClinicalIncident[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [show, setShow] = useState<Show>("open");
  const [reviewing, setReviewing] = useState<ClinicalIncident | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setIncidents(await listIncidents());
    } catch (reason) {
      setError(getUserFacingError(reason, t("incidentReview.loadFailed")));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const isClosed = (row: ClinicalIncident) => row.status === "closed";
  const rows = (incidents ?? []).filter((row) => show === "all" || isClosed(row) === (show === "closed"));

  return (
    <PageShell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeading titleKey="incidentReview.title" subtitleKey="incidentReview.subtitle" />
        <RefreshButton onClick={() => void load()} loading={loading} />
      </div>

      <div className="flex gap-2" role="group" aria-label={t("incidentReview.showLabel")}>
        {SHOW.map(([value, labelKey]) => (
          <button
            key={value}
            type="button"
            aria-pressed={show === value}
            onClick={() => setShow(value)}
            className={`rounded-md border px-3 py-1.5 text-sm ${
              show === value ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card"
            }`}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>

      {error ? <p role="alert" className="rounded-md bg-danger-muted p-4 text-sm text-danger">{error}</p> : null}
      {incidents === null && !error ? (
        <p className="text-sm text-muted-foreground">{t("nurse.loadingIncidents")}</p>
      ) : null}
      {incidents !== null && rows.length === 0 ? (
        <p className="surface-card p-5 text-sm text-muted-foreground">
          {t(show === "open" ? "incidentReview.noneOpen" : "incidentReview.none")}
        </p>
      ) : null}

      <ul className="space-y-3">
        {rows.map((row) => (
          <li key={row.id} className="surface-card space-y-2 p-5 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold">
                {incidentLabel(INCIDENT_TYPES, row.incident_type)}
                <span className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${SEVERITY_TONE[row.severity] ?? "bg-muted"}`}>
                  {incidentLabel(SEVERITIES, row.severity)}
                </span>
              </h2>
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs">
                {INCIDENT_STATUS_LABELS[row.status] ?? row.status}
              </span>
            </div>
            <p className="text-muted-foreground">
              {[
                formatDateTime(row.occurred_at, undefined, locale),
                row.ward_name ? localizeField(row.ward_name, row.ward_name_hi) : null,
                row.department_name ? localizeField(row.department_name, row.department_name_hi) : null,
                row.patient_name
                  ? [row.patient_name, row.patient_identifier ? `(${row.patient_identifier})` : ""].join(" ").trim()
                  : t("incidentReview.noPatient"),
              ].filter(Boolean).join(" · ")}
            </p>
            <Fact label={t("incidentReview.whatHappened")} text={row.description} />
            <Fact label={t("incidentReview.doneAtOnce")} text={row.immediate_action} />
            {row.root_cause ? <Fact label={t("incidentReview.cause")} text={row.root_cause} /> : null}
            {row.corrective_action ? <Fact label={t("incidentReview.change")} text={row.corrective_action} /> : null}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <p className="text-xs text-muted-foreground">
                {t("incidentReview.reportedBy", {
                  name: row.reported_by_name || "—", when: formatDateTime(row.reported_at, undefined, locale),
                })}
                {row.reviewed_at
                  ? ` ${t("incidentReview.reviewedBy", {
                      name: row.reviewed_by_name || "—", when: formatDateTime(row.reviewed_at, undefined, locale),
                    })}`
                  : ""}
              </p>
              {isClosed(row) ? null : (
                <button
                  type="button"
                  onClick={() => setReviewing(row)}
                  className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
                >
                  {t("incidentReview.review")}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      {reviewing ? (
        <ReviewDialog
          incident={reviewing}
          onClose={() => setReviewing(null)}
          onSaved={(saved) => {
            setIncidents((current) => current?.map((row) => (row.id === saved.id ? saved : row)) ?? null);
            setReviewing(null);
            toast.success(t(saved.status === "closed" ? "incidentReview.closedNow" : "incidentReview.saved"));
          }}
        />
      ) : null}
    </PageShell>
  );
}

function Fact({ label, text }: { label: string; text: string }) {
  return (
    <p className="whitespace-pre-wrap break-words">
      <span className="font-medium">{label}:</span> {text}
    </p>
  );
}

function ReviewDialog({ incident, onClose, onSaved }: {
  incident: ClinicalIncident;
  onClose: () => void;
  onSaved: (incident: ClinicalIncident) => void;
}) {
  const { t } = useLocale();
  const [status, setStatus] = useState<ClinicalIncidentStatus>(
    incident.status === "action_taken" ? "action_taken" : "under_review",
  );
  const [cause, setCause] = useState(incident.root_cause ?? "");
  const [change, setChange] = useState(incident.corrective_action ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closing = status === "closed";
  const incomplete = closing && (!cause.trim() || !change.trim());

  async function save() {
    setBusy(true);
    setError(null);
    try {
      onSaved(await reviewIncident(incident.id, {
        status, root_cause: cause.trim() || null, corrective_action: change.trim() || null,
      }));
    } catch (reason) {
      setError(getUserFacingError(reason, t("reasonDialog.failed")));
      setBusy(false);
    }
  }

  const field = "min-h-24 w-full rounded-md border border-border bg-background px-3 py-2 text-foreground";
  return (
    <Modal
      open
      onClose={onClose}
      title={t("incidentReview.dialogTitle", { type: incidentLabel(INCIDENT_TYPES, incident.incident_type) })}
      size="form"
      keepOnOutsideClick
      disableClose={busy}
    >
      <form
        className="space-y-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !incomplete) void save();
        }}
      >
        <Fact label={t("incidentReview.whatHappened")} text={incident.description} />
        <label className="block space-y-1">
          <span className="font-medium">{t("incidentReview.step")}</span>
          <select
            className="w-full rounded-md border border-border bg-background px-3 py-2"
            value={status}
            onChange={(event) => setStatus(event.target.value as ClinicalIncidentStatus)}
          >
            {NEXT.map((value) => (
              <option key={value} value={value}>{INCIDENT_STATUS_LABELS[value]}</option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="font-medium">{t("incidentReview.causeQuestion")}{closing ? " *" : ""}</span>
          <textarea className={field} maxLength={4000} value={cause} onChange={(event) => setCause(event.target.value)} />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">{t("incidentReview.changeQuestion")}{closing ? " *" : ""}</span>
          <textarea className={field} maxLength={4000} value={change} onChange={(event) => setChange(event.target.value)} />
        </label>
        {closing ? <p className="text-muted-foreground">{t("incidentReview.closeHint")}</p> : null}
        {error ? <p role="alert" className="text-danger">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-md border border-border px-4 py-2">
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || incomplete}
            className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy ? t("common.saving") : t(closing ? "incidentReview.closeIncident" : "incidentReview.save")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
