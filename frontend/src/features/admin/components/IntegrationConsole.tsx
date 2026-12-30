"use client";

import { useEffect, useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Clock,
  Eye,
  Lock,
  Radio,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import {
  fetchDeadLetters,
  fetchOutboxEvents,
  fetchOutboxMetrics,
  replayDeadLetter,
  type OutboxDeadLetter,
  type OutboxEvent,
  type OutboxMetrics,
} from "../api/outbox";
import { formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

const EVENT_STATUS_KEYS: Record<OutboxEvent["status"], MessageKey> = {
  pending: "integration.status.pending",
  in_flight: "integration.status.inFlight",
  sent: "integration.status.sent",
  dead_letter: "integration.status.deadLetter",
};

/** Record types as they appear in `<type>_bundle_built` events. */
const BUNDLE_LABELS: Record<string, MessageKey> = {
  discharge_summary: "integration.event.dischargeSummary",
  dischargesummary: "integration.event.dischargeSummary",
  prescription: "integration.event.prescription",
  diagnosticreport: "integration.event.diagnosticReport",
  opconsultation: "integration.event.opConsultation",
  wellnessrecord: "integration.event.wellnessRecord",
  immunizationrecord: "integration.event.immunizationRecord",
  healthdocumentrecord: "integration.event.healthDocument",
  invoice: "integration.event.invoice",
};

/** The stored code in words: "Discharge summary ready to send". */
function eventLabel(code: string, t: (key: MessageKey) => string): string {
  if (code === "abha_linked") return t("integration.event.abhaLinked");
  if (code === "abha_unlinked") return t("integration.event.abhaUnlinked");
  const bundle = /^(.+)_bundle_built$/.exec(code);
  const key = bundle ? BUNDLE_LABELS[bundle[1]!] : undefined;
  return key ? t(key) : code.replaceAll("_", " ");
}

function recordLabel(code: string, t: (key: MessageKey) => string): string {
  if (code === "fhir_bundle") return t("integration.record.document");
  if (code === "patient") return t("integration.record.patient");
  return code.replaceAll("_", " ");
}

function formatLag(seconds: number, locale: "en" | "hi"): string {
  const s = Math.max(0, Math.round(seconds));
  const u = locale === "hi"
    ? { d: "दि", h: "घं", m: "मि", s: "से" }
    : { d: "d", h: "h", m: "m", s: "s" };
  if (s === 0) return `0${u.s}`;
  if (s < 60) return `${s}${u.s}`;
  const mins = Math.floor(s / 60);
  const remS = s % 60;
  if (mins < 60) return remS > 0 ? `${mins}${u.m} ${remS}${u.s}` : `${mins}${u.m}`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return remM > 0 ? `${hrs}${u.h} ${remM}${u.m}` : `${hrs}${u.h}`;
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH > 0 ? `${days}${u.d} ${remH}${u.h}` : `${days}${u.d}`;
}

export function IntegrationConsole() {
  const { t, locale } = useLocale();
  const [metrics, setMetrics] = useState<OutboxMetrics | null>(null);
  const [events, setEvents] = useState<OutboxEvent[]>([]);
  const [deadLetters, setDeadLetters] = useState<OutboxDeadLetter[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<"dlq" | "events">("dlq");

  // Inspection modal
  const [inspectItem, setInspectItem] = useState<OutboxDeadLetter | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    try {
      setLoading(true);
      setError(null);
      const [m, d, e] = await Promise.all([
        fetchOutboxMetrics(),
        fetchDeadLetters(),
        fetchOutboxEvents({ limit: 40 }),
      ]);
      setMetrics(m);
      setDeadLetters(d);
      setEvents(e);
    } catch (err) {
      // Zeroes and an empty queue would read as "nothing is waiting".
      setError(err instanceof Error ? err.message : t("integration.loadFailed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const handleReplay = async (dl: OutboxDeadLetter) => {
    try {
      setReplayingId(dl.id);
      setSuccessMsg(null);
      await replayDeadLetter(dl.id);
      setSuccessMsg(
        t("integration.replaySuccess", {
          eventType: eventLabel(dl.event_type, t),
          idPrefix: dl.id.slice(0, 8),
        }),
      );
      await loadData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("integration.replayFailed"));
    } finally {
      setReplayingId(null);
    }
  };

  const switchedOff = metrics?.events_enabled === false;
  const hasFailed = (metrics?.dead_letter_count ?? 0) > 0;

  return (
    <PageShell>
      <PageHeader
        title={t("integration.title")}
        subtitle={t("integration.subtitle")}
        actions={
          <RefreshButton onClick={() => void loadData()} loading={loading} />
        }
      />

      {switchedOff ? (
        <div role="status" className="rounded-xl border border-border bg-muted/40 p-4 text-sm">
          <p className="font-semibold text-foreground">{t("integration.off.title")}</p>
          <p className="mt-1 text-muted-foreground">{t("integration.off.body")}</p>
          {metrics && metrics.pending_count > 0 ? (
            <p className="mt-1 text-muted-foreground">{t("integration.off.leftover", { count: metrics.pending_count })}</p>
          ) : null}
        </div>
      ) : null}

      {/* Metrics Row */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground uppercase">{t("integration.metric.pendingQueue")}</span>
            <Clock className="h-4 w-4 text-amber-500" />
          </div>
          <div className="mt-2 text-2xl font-black text-foreground">{metrics?.pending_count ?? "—"}</div>
          <p className="text-[10px] text-muted-foreground mt-0.5">{t("integration.metric.pendingHint")}</p>
        </div>

        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground uppercase">{t("integration.metric.inFlight")}</span>
            <Activity className="h-4 w-4 text-sky-500" />
          </div>
          <div className="mt-2 text-2xl font-black text-foreground">{metrics?.in_flight_count ?? "—"}</div>
          <p className="text-[10px] text-muted-foreground mt-0.5">{t("integration.metric.inFlightHint")}</p>
        </div>

        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground uppercase">{t("integration.metric.delivered")}</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 text-2xl font-black text-foreground">{metrics?.sent_count ?? "—"}</div>
          <p className="text-[10px] text-muted-foreground mt-0.5">{t("integration.metric.deliveredHint")}</p>
        </div>

        <div className={`rounded-2xl border p-4 shadow-sm ${hasFailed ? "border-destructive/30 bg-destructive/5" : "border-border bg-card"}`}>
          <div className="flex items-center justify-between">
            <span className={`text-[11px] font-semibold uppercase ${hasFailed ? "text-destructive" : "text-muted-foreground"}`}>{t("integration.metric.dlq")}</span>
            <AlertOctagon className={`h-4 w-4 ${hasFailed ? "text-destructive" : "text-muted-foreground"}`} />
          </div>
          <div className={`mt-2 text-2xl font-black ${hasFailed ? "text-destructive" : "text-foreground"}`}>{metrics?.dead_letter_count ?? "—"}</div>
          <p className="text-[10px] text-muted-foreground mt-0.5">{t("integration.metric.dlqHint")}</p>
        </div>

        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm col-span-2 md:col-span-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground uppercase">{t("integration.metric.publishLag")}</span>
            <Radio className="h-4 w-4 text-primary" />
          </div>
          <div className="mt-2 text-2xl font-black text-foreground whitespace-nowrap">
            {metrics ? formatLag(metrics.delivery_lag_seconds ?? 0, locale) : "—"}
          </div>
          <p className="text-[10px] text-muted-foreground mt-0.5">{t("integration.metric.publishLagHint")}</p>
        </div>
      </div>

      {error ? (
        <p role="alert" className="rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {successMsg && (
        <div className="flex items-center gap-2 rounded-xl bg-emerald-500/10 p-3 text-xs text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Tabs */}
      <div className="rounded-2xl border border-border bg-card overflow-hidden shadow-sm">
        <div className="flex items-center border-b border-border px-4 pt-3 bg-muted/20">
          <button
            onClick={() => setActiveTab("dlq")}
            className={`pb-3 px-3 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              activeTab === "dlq"
                ? "border-destructive text-destructive"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <ShieldAlert className="h-4 w-4" />
            {t("integration.tab.dlq", { count: deadLetters.length })}
          </button>
          <button
            onClick={() => setActiveTab("events")}
            className={`pb-3 px-3 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              activeTab === "events"
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Activity className="h-4 w-4" />
            {t("integration.tab.events", { count: events.length })}
          </button>
        </div>

        {activeTab === "dlq" ? (
          <div className="p-4">
            {deadLetters.length === 0 ? (
              !switchedOff && ((metrics?.pending_count ?? 0) > 0 || (metrics?.in_flight_count ?? 0) > 0) ? (
                <div className="text-center py-10 px-4 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-xs space-y-1.5">
                  <Clock className="h-8 w-8 mx-auto text-amber-500" />
                  <p className="font-semibold">
                    {t("integration.dlqEmptyPendingTitle", {
                      pending: metrics?.pending_count ?? 0,
                      inFlight: metrics?.in_flight_count ?? 0,
                    })}
                  </p>
                  <p className="text-[11px] opacity-90">{t("integration.dlqEmptyPendingHint")}</p>
                </div>
              ) : (
                <div className="text-center py-12 text-muted-foreground text-xs">
                  <CheckCircle2 className="h-8 w-8 mx-auto mb-2 text-emerald-500 opacity-60" />
                  {t("integration.dlqEmpty")}
                </div>
              )
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/50 text-muted-foreground font-semibold">
                    <tr>
                      <th className="p-3">{t("integration.col.eventType")}</th>
                      <th className="p-3">{t("integration.col.aggregate")}</th>
                      <th className="p-3">{t("integration.col.errorReason")}</th>
                      <th className="p-3">{t("integration.col.failedAt")}</th>
                      <th className="p-3">{t("integration.col.replays")}</th>
                      <th className="p-3 text-right">{t("integration.col.actions")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {deadLetters.map((dl) => (
                      <tr key={dl.id} className="hover:bg-muted/30">
                        <td className="p-3 font-semibold text-foreground" title={dl.event_type}>
                          {eventLabel(dl.event_type, t)}
                        </td>
                        <td className="p-3 text-muted-foreground">
                          <span className="font-semibold text-foreground">{recordLabel(dl.aggregate_type, t)}</span>{" "}
                          <span className="font-mono text-[11px]">{dl.aggregate_id.slice(0, 8)}...</span>
                        </td>
                        <td className="p-3 text-destructive max-w-xs truncate" title={dl.error_message}>
                          {dl.error_message}
                        </td>
                        <td className="p-3 font-mono text-muted-foreground">
                          {formatDateTime(dl.failed_at, "Asia/Kolkata")}
                        </td>
                        <td className="p-3 font-mono">{dl.replay_count}</td>
                        <td className="p-3 text-right space-x-2">
                          <button
                            onClick={() => setInspectItem(dl)}
                            className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted"
                          >
                            <Eye className="h-3 w-3" />
                            {t("integration.payload")}
                          </button>
                          <button
                            disabled={switchedOff || replayingId === dl.id}
                            onClick={() => handleReplay(dl)}
                            className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50 shadow-sm"
                          >
                            <RotateCcw className={`h-3 w-3 ${replayingId === dl.id ? "animate-spin" : ""}`} />
                            {t("integration.replay")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
          /* Events Stream */
          <div className="p-4">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-muted/50 text-muted-foreground font-semibold">
                  <tr>
                    <th className="p-3">{t("integration.col.seq")}</th>
                    <th className="p-3">{t("integration.col.eventType")}</th>
                    <th className="p-3">{t("integration.col.aggregate")}</th>
                    <th className="p-3">{t("integration.col.status")}</th>
                    <th className="p-3">{t("integration.col.attempts")}</th>
                    <th className="p-3">{t("integration.col.created")}</th>
                    <th className="p-3">{t("integration.col.sent")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {events.map((e) => (
                    <tr key={e.id} className="hover:bg-muted/30">
                      <td className="p-3 font-mono font-bold text-muted-foreground">{e.sequence}</td>
                      <td className="p-3 font-semibold text-foreground" title={e.event_type}>{eventLabel(e.event_type, t)}</td>
                      <td className="p-3 text-muted-foreground">
                        {recordLabel(e.aggregate_type, t)}{" "}
                        <span className="font-mono text-[11px]">{e.aggregate_id.slice(0, 8)}</span>
                      </td>
                      <td className="p-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            e.status === "sent"
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                              : e.status === "pending"
                              ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                              : e.status === "in_flight"
                              ? "bg-sky-500/10 text-sky-600 dark:text-sky-400"
                              : "bg-destructive/10 text-destructive"
                          }`}
                        >
                          {t(EVENT_STATUS_KEYS[e.status] ?? "integration.status.pending")}
                        </span>
                      </td>
                      <td className="p-3 font-mono">{e.attempts}</td>
                      <td className="p-3 font-mono text-muted-foreground">
                        {formatDateTime(e.created_at, "Asia/Kolkata")}
                      </td>
                      <td className="p-3 font-mono text-muted-foreground">
                        {e.sent_at ? formatDateTime(e.sent_at, "Asia/Kolkata") : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Payload Inspection Modal */}
      {inspectItem && (
        <Overlay onClose={() => setInspectItem(null)} labelledBy="window-title-integrationconsole-1">
          <div className="w-full max-w-lg rounded-2xl border border-border bg-card p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between pb-4 border-b border-border">
              <div className="flex items-center gap-2">
                <Lock className="h-5 w-5 text-emerald-500" />
                <div>
                  <h3 id="window-title-integrationconsole-1" className="text-lg font-bold text-card-foreground">{t("integration.modal.title")}</h3>
                  <p className="text-xs text-muted-foreground">{t("integration.modal.subtitle")}</p>
                </div>
              </div>
              <button
                onClick={() => setInspectItem(null)}
                className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div className="p-3 rounded-xl bg-muted/40 border border-border text-xs space-y-1">
                <div>
                  <strong>{t("integration.modal.event")}</strong> {eventLabel(inspectItem.event_type, t)}
                </div>
                <div>
                  <strong>{t("integration.modal.aggregate")}</strong> {recordLabel(inspectItem.aggregate_type, t)} ({inspectItem.aggregate_id})
                </div>
                <div className="text-destructive">
                  <strong>{t("integration.modal.failure")}</strong> {inspectItem.error_message}
                </div>
              </div>

              <div>
                <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground block mb-1">
                  {t("integration.modal.redactedJson")}
                </span>
                <div className="p-3 rounded-xl bg-background border border-border max-h-60 overflow-y-auto font-mono text-xs">
                  <pre className="whitespace-pre-wrap">
                    {JSON.stringify(inspectItem.payload_redacted, null, 2)}
                  </pre>
                </div>
              </div>

              <div className="pt-4 border-t border-border flex justify-end">
                <button
                  type="button"
                  onClick={() => setInspectItem(null)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-muted-foreground hover:bg-muted transition-colors"
                >
                  {t("common.close")}
                </button>
              </div>
            </div>
          </div>
        </Overlay>
      )}
    </PageShell>
  );
}
