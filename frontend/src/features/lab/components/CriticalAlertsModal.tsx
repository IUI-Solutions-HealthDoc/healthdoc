"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle, Clock, X } from "lucide-react";
import { acknowledgeCriticalAlert, listCriticalAlerts } from "@/features/lab/api";
import type { CriticalAlert } from "@/features/lab/types";
import { Overlay } from "@/components/ui/Overlay";
import { formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

/** The server refuses a shorter one too (CriticalAlertAcknowledgeRequest). */
const NOTE_MIN = 10;

/** Picked instead of typed, and still editable before it is saved. */
const QUICK_NOTES: MessageKey[] = [
  "lab.critical.quick.treating",
  "lab.critical.quick.informed",
  "lab.critical.quick.repeat",
  "lab.critical.quick.known",
];

const noteTooShort = (note: string | undefined) => (note ?? "").trim().length < NOTE_MIN;

interface CriticalAlertsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAlertAcknowledged?: () => void;
}

export function CriticalAlertsModal({
  isOpen,
  onClose,
  onAlertAcknowledged,
}: CriticalAlertsModalProps) {
  const { t, locale } = useLocale();
  const [alerts, setAlerts] = useState<CriticalAlert[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<"unacknowledged" | "all">("unacknowledged");
  const [ackNote, setAckNote] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchAlerts = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listCriticalAlerts(filter);
      setAlerts(res.items);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("lab.critical.errLoad"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      void fetchAlerts();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch when filter or open changes
  }, [isOpen, filter]);

  const handleAcknowledge = async (alertId: string) => {
    const note = ackNote[alertId] || "";
    setSubmittingId(alertId);
    setError(null);
    try {
      await acknowledgeCriticalAlert(alertId, note);
      await fetchAlerts();
      if (onAlertAcknowledged) {
        onAlertAcknowledged();
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("lab.critical.errAck"));
    } finally {
      setSubmittingId(null);
    }
  };

  if (!isOpen) return null;

  const unackCount = alerts.filter((a) => a.status === "unacknowledged").length;

  return (
    <Overlay onClose={onClose} labelledBy="critical-alerts-title">
      <div className="relative flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl border border-red-200 bg-card shadow-2xl dark:border-red-900/50">
        <div className="flex items-center justify-between border-b border-border bg-red-50/70 px-6 py-4 dark:bg-red-950/30">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-600 text-white shadow-md">
              <AlertTriangle size={22} className="animate-bounce" />
            </div>
            <div>
              <h2 id="critical-alerts-title" className="text-lg font-bold text-red-950 dark:text-red-200">
                {t("lab.critical.title")}
              </h2>
              <p className="text-xs text-red-800/80 dark:text-red-300/80">{t("lab.critical.subtitle")}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t("lab.critical.closeDialog")}
          >
            <X size={20} />
          </button>
        </div>

        <div className="flex items-center justify-between border-b border-border px-6 py-3 bg-muted/20">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setFilter("unacknowledged")}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                filter === "unacknowledged"
                  ? "bg-red-600 text-white shadow-xs"
                  : "bg-muted text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("lab.critical.filterUnacknowledged", { count: unackCount })}
            </button>
            <button
              type="button"
              onClick={() => setFilter("all")}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                filter === "all"
                  ? "bg-primary text-white shadow-xs"
                  : "bg-muted text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("lab.critical.filterAll")}
            </button>
          </div>
          <button
            type="button"
            onClick={() => void fetchAlerts()}
            className="text-xs font-medium text-primary hover:underline"
          >
            {t("common.refresh")}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {error && (
            <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300">
              {error}
            </div>
          )}

          {loading ? (
            <div className="py-12 text-center text-sm text-muted-foreground animate-pulse">
              {t("lab.critical.loading")}
            </div>
          ) : alerts.length === 0 ? (
            <div className="py-12 text-center">
              <CheckCircle size={40} className="mx-auto mb-3 text-emerald-500" />
              <p className="text-sm font-semibold text-foreground">{t("lab.critical.emptyTitle")}</p>
              <p className="text-xs text-muted-foreground mt-1">{t("lab.critical.emptyDescription")}</p>
            </div>
          ) : (
            alerts.map((alert) => {
              const isUnack = alert.status === "unacknowledged";
              // A critical scan has a finding, not a measured value: its
              // stored "1 critical_finding" is a marker, not a result.
              const isScan = alert.unit === "critical_finding";
              return (
                <div
                  key={alert.id}
                  className={`rounded-lg border p-4 transition-all ${
                    isUnack
                      ? "border-red-300 bg-red-50/40 shadow-xs dark:border-red-900/60 dark:bg-red-950/20"
                      : "border-border bg-card opacity-80"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                          {t("lab.critical.panicBadge")}
                        </span>
                        <span className="font-semibold text-sm text-foreground">
                          {isScan || alert.analyte_code === alert.analyte_name
                            ? alert.analyte_name
                            : `${alert.analyte_name} (${alert.analyte_code})`}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {isScan ? t("lab.critical.scanKind", { kind: alert.test_code }) : t("lab.critical.inTest", { code: alert.test_code })}
                        </span>
                      </div>
                      <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-3">
                        <span className="flex items-center gap-1">
                          <Clock size={12} /> {formatDateTime(alert.created_at, undefined, locale)}
                        </span>
                        <span className="font-medium text-foreground">
                          {alert.patient_name
                            ? `${alert.patient_name}${alert.patient_uhid ? ` (${alert.patient_uhid})` : ""}`
                            : t("lab.critical.patientUnnamed")}
                        </span>
                        {alert.ward_name ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                            {alert.ward_name}
                          </span>
                        ) : null}
                        {alert.accession_number ? (
                          <span>
                            {t("lab.critical.accession")}{" "}
                            <code className="text-foreground">{alert.accession_number}</code>
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {isScan ? (
                      <div className="text-sm font-semibold text-red-600">{t("lab.critical.scanFinding")}</div>
                    ) : (
                      <div>
                        <div className="text-2xl font-black text-red-600 dark:text-red-400">
                          {alert.value}{" "}
                          <span className="text-sm font-normal text-muted-foreground">{alert.unit || ""}</span>
                        </div>
                        {alert.critical_high != null || alert.critical_low != null ? (
                          <div className="text-[11px] text-muted-foreground">
                            {t("lab.critical.thresholdLabel")}{" "}
                            {[
                              alert.critical_low != null ? t("lab.critical.thresholdLow", { value: alert.critical_low }) : null,
                              alert.critical_high != null ? t("lab.critical.thresholdHigh", { value: alert.critical_high }) : null,
                            ].filter(Boolean).join(" · ")}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>

                  {alert.taken_back ? (
                    <p className="mt-3 rounded-md bg-warning-muted p-2 text-xs font-medium text-warning">
                      {t("lab.critical.takenBack")}
                    </p>
                  ) : null}

                  <div className="mt-4 pt-3 border-t border-border/60">
                    {isUnack ? (
                      <>
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                        <select
                          aria-label={t("lab.critical.quickNote")}
                          value=""
                          onChange={(e) => setAckNote({ ...ackNote, [alert.id]: e.target.value })}
                          className="rounded-lg border border-border bg-background px-2 py-1.5 text-xs text-foreground sm:max-w-44"
                        >
                          <option value="">{t("lab.critical.quickNote")}</option>
                          {QUICK_NOTES.map((key) => (
                            <option key={key} value={t(key)}>{t(key)}</option>
                          ))}
                        </select>
                        <input
                          type="text"
                          aria-label={t("lab.critical.noteLabel")}
                          maxLength={500}
                          placeholder={t("lab.critical.ackPlaceholder")}
                          value={ackNote[alert.id] || ""}
                          onChange={(e) => setAckNote({ ...ackNote, [alert.id]: e.target.value })}
                          className="flex-1 rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500"
                        />
                        <button
                          type="button"
                          onClick={() => void handleAcknowledge(alert.id)}
                          disabled={submittingId === alert.id || noteTooShort(ackNote[alert.id])}
                          className="rounded-lg bg-red-600 px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-1 disabled:opacity-50"
                        >
                          {submittingId === alert.id
                            ? t("lab.critical.acknowledging")
                            : t("lab.critical.acknowledge")}
                        </button>
                      </div>
                      {noteTooShort(ackNote[alert.id]) ? (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          {t("lab.critical.noteNeeded", { count: NOTE_MIN })}
                        </p>
                      ) : null}
                      </>
                    ) : (
                      <div className="flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400">
                        <CheckCircle size={14} />
                        <span className="font-semibold">
                          {t("lab.critical.acknowledgedAt", {
                            time: alert.acknowledged_at ? formatDateTime(alert.acknowledged_at, undefined, locale) : "",
                          })}
                        </span>
                        {alert.acknowledgement_note && (
                          <span className="text-muted-foreground italic">
                            — &ldquo;{alert.acknowledgement_note}&rdquo;
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="border-t border-border px-6 py-3 bg-muted/10 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-4 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
          >
            {t("common.close")}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
