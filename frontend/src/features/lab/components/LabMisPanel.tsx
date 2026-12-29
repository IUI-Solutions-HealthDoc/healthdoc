"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";

import { getLabMisSummary } from "@/features/lab/api";
import type { LabMisSummary } from "@/features/lab/types";
import { ApiError, formatDateTime } from "@/lib/api";
import { localToday } from "@/lib/dates";
import { formatDurationMinutes } from "@/lib/format-duration";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/AsyncState";
import { toast } from "@/components/ui/toast";
import { useLocale, type MessageKey } from "@/lib/i18n";

function defaultRange(): { from: string; to: string } {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 30);
  return {
    from: localToday(from),
    to: localToday(to),
  };
}

const TAT_COLUMNS: MessageKey[] = [
  "lab.col.test",
  "lab.mis.col.samples",
  "lab.mis.col.avgTat",
  "lab.mis.col.medianTat",
];

/** What each stored status means at the bench, in the worklist's words. */
const STATUS_LABELS: Record<string, MessageKey> = {
  placed: "nurse.taskColOrdered",
  in_progress: "lab.filter.inProgress",
  completed: "lab.msg.enteredAwaitingVerification",
  released: "lab.msg.verifiedReleased",
  cancelled: "appointment.status.cancelled",
};

const PANIC_COLUMNS: MessageKey[] = [
  "lab.col.test",
  "lab.mis.col.critical",
  "lab.mis.col.total",
  "lab.mis.col.ratePct",
];

export function LabMisPanel() {
  const { t, locale } = useLocale();
  const initial = defaultRange();
  const [dateFrom, setDateFrom] = useState(initial.from);
  const [dateTo, setDateTo] = useState(initial.to);
  const [summary, setSummary] = useState<LabMisSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const load = useCallback(async (manual = false) => {
    setLoading(true);
    try {
      const fromIso = `${dateFrom}T00:00:00.000Z`;
      const toIso = `${dateTo}T23:59:59.999Z`;
      setSummary(await getLabMisSummary(fromIso, toIso));
      setLastUpdated(new Date().toISOString());
      setError(null);
      if (manual) toast.success(t("lab.mis.refreshed"));
    } catch (reason) {
      setSummary(null);
      setError(reason instanceof ApiError ? reason.message : t("lab.errLoadMis"));
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-4">
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("lab.mis.from")}</span>
          <input
            type="date"
            className="block rounded-md border border-border px-3 py-2"
            value={dateFrom}
            onChange={(event) => setDateFrom(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("lab.mis.to")}</span>
          <input
            type="date"
            className="block rounded-md border border-border px-3 py-2"
            value={dateTo}
            onChange={(event) => setDateTo(event.target.value)}
          />
        </label>
        <button
          type="button"
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          onClick={() => void load(true)}
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          {loading ? t("common.loading") : t("common.refresh")}
        </button>
        {lastUpdated ? (
          <span className="text-xs text-muted-foreground">
            {t("lab.mis.lastUpdated", { time: formatDateTime(lastUpdated, "Asia/Kolkata") })}
          </span>
        ) : null}
      </div>

      {loading && !summary ? <LoadingState label={t("lab.mis.loading")} /> : null}
      {error ? <ErrorState message={error} onRetry={() => void load()} /> : null}

      {summary ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard label={t("lab.mis.ordersInRange")} value={String(summary.total_orders)} />
            <MetricCard label={t("lab.mis.finalResults")} value={String(summary.total_results)} />
            <MetricCard
              label={t("lab.mis.notReleased")}
              value={String(
                summary.order_counts_by_status
                  .filter((row) => row.status !== "released" && row.status !== "cancelled")
                  .reduce((sum, row) => sum + row.count, 0),
              )}
            />
            <MetricCard
              label={t("lab.mis.panicTests")}
              value={String(summary.panic_frequency.filter((row) => row.critical_count > 0).length)}
            />
          </div>

          <section className="surface-card overflow-hidden">
            <h3 className="border-b border-border px-4 py-3 font-medium">{t("lab.mis.turnaroundByTest")}</h3>
            {summary.tat_by_test.length === 0 ? (
              <EmptyState
                title={t("lab.mis.noTatTitle")}
                description={t("lab.mis.noTatDescription")}
              />
            ) : (
              <table className="min-w-full border-collapse text-sm">
                <thead className="bg-muted">
                  <tr>
                    {TAT_COLUMNS.map((labelKey) => (
                      <th key={labelKey} className="px-4 py-2 text-left">
                        {t(labelKey)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {summary.tat_by_test.map((row) => (
                    <tr key={row.test_name} className="border-b border-border last:border-none">
                      <td className="px-4 py-2 font-medium">{row.test_name}</td>
                      <td className="px-4 py-2 tabular-nums">{row.sample_count}</td>
                      <td className="px-4 py-2 tabular-nums">
                        {row.avg_tat_minutes != null ? formatDurationMinutes(row.avg_tat_minutes, locale) : "—"}
                      </td>
                      <td className="px-4 py-2 tabular-nums">
                        {row.median_tat_minutes != null ? formatDurationMinutes(row.median_tat_minutes, locale) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="surface-card overflow-hidden">
              <h3 className="border-b border-border px-4 py-3 font-medium">{t("lab.mis.ordersByStatus")}</h3>
              {summary.order_counts_by_status.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">{t("lab.mis.noOrdersInRange")}</p>
              ) : (
                <ul className="divide-y divide-border">
                  {summary.order_counts_by_status.map((row) => (
                    <li
                      key={row.status}
                      className="flex items-center justify-between px-4 py-2 text-sm"
                    >
                      <span>{STATUS_LABELS[row.status] ? t(STATUS_LABELS[row.status]!) : row.status.replaceAll("_", " ")}</span>
                      <span className="font-medium tabular-nums">{row.count}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="surface-card overflow-hidden">
              <h3 className="border-b border-border px-4 py-3 font-medium">{t("lab.mis.criticalFrequency")}</h3>
              {summary.panic_frequency.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">{t("lab.mis.noPanicInRange")}</p>
              ) : (
                <table className="min-w-full border-collapse text-sm">
                  <thead className="bg-muted">
                    <tr>
                      {PANIC_COLUMNS.map((labelKey) => (
                        <th key={labelKey} className="px-4 py-2 text-left">
                          {t(labelKey)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {summary.panic_frequency.map((row) => (
                      <tr key={row.test_name} className="border-b border-border last:border-none">
                        <td className="px-4 py-2">{row.test_name}</td>
                        <td className="px-4 py-2 tabular-nums text-danger">{row.critical_count}</td>
                        <td className="px-4 py-2 tabular-nums">{row.total_count}</td>
                        <td className="px-4 py-2 tabular-nums">{row.panic_rate_pct.toFixed(1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}

function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="surface-card p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}
