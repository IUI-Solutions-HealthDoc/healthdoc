"use client";

/**
 * The head-of-department's screen.
 *
 * Eight endpoints existed for this role and there was no route, no page and no
 * sidebar entry. An HOD logged in and had nowhere to go: they could approve an
 * indent only by finding it on the storekeeper's inventory screen, and could
 * not see their department's queues, workload, escalations or outstanding lab
 * work at all.
 *
 * THE DEPARTMENT COMES FROM THE SESSION, NOT A PICKER.
 *
 * Every hod-dashboard endpoint is gated `require_roles("hod", "admin")` and
 * scoped to the caller's FACILITY — the department is a path parameter the
 * server does not check against the caller. A picker would therefore let the
 * head of Medicine read Surgery's workload and pending approvals. So the screen
 * reads `department` from /users/me and offers no choice.
 *
 * An admin has no department and legitimately oversees all of them; rather than
 * invent a picker for them here, the screen says plainly that it is a
 * departmental view. Giving admins a cross-department version is a real feature
 * with its own scoping questions, not a dropdown.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { useCurrentUser } from "@/features/session/useCurrentUser";
import { ApiError, formatDateTime } from "@/lib/api";
import { formatDurationMinutes } from "@/lib/format-duration";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";

import {
  getOverview,
  getWorkload,
  listEscalations,
  listPendingApprovals,
  listPendingLabOrders,
} from "./api";
import { QueueHandOver } from "./QueueHandOver";
import { RosterManager } from "./RosterManager";
import type {
  DepartmentWorkload,
  EmergencyEscalation,
  HodOverview,
  PendingApproval,
  PendingLabOrder,
} from "./types";

/**
 * The business date, as the FACILITY reckons it.
 *
 * `overview_date` and `workload_date` are required parameters with no server
 * default, and the day boundary that matters is the hospital's, not the
 * browser's. A device left on UTC would otherwise ask for yesterday's dashboard
 * for the first five and a half hours of every Indian working day — the same
 * business-date rule the backend applies with
 * `(now() AT TIME ZONE facilities.timezone)::date`.
 */
function facilityToday(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatLabStatus(
  status: string,
  t: (key: MessageKey) => string,
): { label: string; tone: string } {
  switch (status) {
    case "placed":
      return { label: t("hod.labStatus.ordered"), tone: "bg-slate-100 text-slate-800" };
    case "accepted":
      return { label: t("hod.labStatus.accepted"), tone: "bg-sky-100 text-sky-900" };
    case "in_progress":
      return { label: t("hod.labStatus.inProgress"), tone: "bg-amber-100 text-amber-900" };
    case "completed":
      return { label: t("hod.labStatus.awaitingVerification"), tone: "bg-indigo-100 text-indigo-900" };
    default:
      return { label: status.replaceAll("_", " "), tone: "bg-muted text-muted-foreground" };
  }
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="rounded border border-border p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${tone ?? ""}`}>{value}</p>
    </div>
  );
}

export function HodDashboard() {
  const { localizeField, t, locale } = useLocale();
  const { user, loading: sessionLoading } = useCurrentUser();
  const department = user?.department ?? null;

  const [overview, setOverview] = useState<HodOverview | null>(null);
  const [workload, setWorkload] = useState<DepartmentWorkload | null>(null);
  const [escalations, setEscalations] = useState<EmergencyEscalation[]>([]);
  const [labOrders, setLabOrders] = useState<PendingLabOrder[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  // True only while the figures on screen came from the latest load. A failed
  // refresh used to leave the previous counts up beside "Nothing outstanding",
  // which read as a quiet department when nothing had loaded (QA Dec 2026).
  const [current, setCurrent] = useState(false);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const load = useCallback(async () => {
    if (!department || !user) return;
    setLoading(true);
    const today = facilityToday(user.facility.timezone);
    try {
      // Loaded together: a head looking at "waiting" alongside "escalations"
      // needs both to describe the same moment. Staggered fetches would show a
      // count that no single instant produced.
      const [ov, wl, esc, labs, appr] = await Promise.all([
        getOverview(department.id, today),
        getWorkload(department.id, today),
        listEscalations(department.id),
        listPendingLabOrders(department.id),
        listPendingApprovals(department.id),
      ]);
      setOverview(ov);
      setWorkload(wl);
      setEscalations(esc);
      setLabOrders(labs);
      setApprovals(appr);
      setError(null);
      setCurrent(true);
    } catch (reason) {
      setCurrent(false);
      setError(reason instanceof ApiError ? reason.message : t("hod.errLoadDashboard"));
    } finally {
      setLoading(false);
    }
  }, [department, user, t]);

  useEffect(() => {
    void load();
  }, [load]);

  if (sessionLoading) {
    return <p className="p-6 text-sm text-muted-foreground">{t("hod.loading")}</p>;
  }

  // No department, no dashboard — and say why rather than rendering empty
  // panels that look like a quiet day.
  if (!department) {
    return (
      <div className="space-y-3 p-6">
        <h1 className="text-3xl font-semibold">{t("sidebar.hodDashboard")}</h1>
        <p className="max-w-prose text-sm text-muted-foreground">{t("hod.ui.thisIsADepartmentalViewAnd")}</p>
        <p className="max-w-prose text-sm text-muted-foreground">{t("hod.ui.ifYouHeadADepartmentAnd")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-8 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold">
            {localizeField(department.name, department.name_hi)}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">{t("hod.ui.queuesWorkloadAndApprovalsForTimezone", { timezone: facilityToday(user!.facility.timezone), name_hi: localizeField(user!.facility.name, user!.facility.name_hi) })}</p>
        </div>
        <div className="flex items-baseline gap-4">
          {/* The waiting-room wall screen for this department. It opens in a
              new tab so it can be dragged to the TV without leaving the
              dashboard (QA Dec 2026: nobody could find the display). */}
          <a
            className="text-sm underline"
            href={`/queue-display?department=${encodeURIComponent(department.id)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("hod.openWaitingDisplay")}
          </a>
          <button type="button" className="text-sm underline" onClick={() => void load()}>
            {t("common.refresh")}
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {loading && !current ? (
        <p className="text-sm text-muted-foreground">{t("hod.loading")}</p>
      ) : null}

      {current && !error ? (
        <>
      {workload ? (
        <section className="grid gap-4 sm:grid-cols-4">
          <Stat label={t("hod.waitingNow")} value={workload.total_waiting} />
          <Stat label={t("hod.queuesOpen")} value={workload.queues_open} />
          <Stat label={t("hod.queuesClosed")} value={workload.queues_closed} />
          <Stat label={t("hod.completedToday")} value={workload.completed_today} />
        </section>
      ) : null}

      {escalations.length > 0 ? (
        <section className="space-y-3">
          <h2 className="text-xl font-semibold text-danger">{t("hod.ui.emergencyEscalationsCount", { count: escalations.length })}</h2>
          <p className="text-sm text-muted-foreground">{t("hod.ui.tokensRaisedToEmergencyPriorityAnd")}</p>
          <ul className="space-y-2">
            {escalations.map((e) => (
              <li
                key={e.token_id}
                className="rounded border border-danger p-3 text-sm"
              >
                <span className="font-medium">{e.token_display}</span>
                <span className="text-muted-foreground">
                  {" "}
                  · {e.status}
                  {e.doctor_name ? ` · ${e.doctor_name}` : ` · ${t("hod.noDoctorAssigned")}`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">{t("hod.queuesSection")}</h2>
        {overview && overview.queues.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("hod.noQueuesToday")}
          </p>
        ) : null}
        <ul className="space-y-2">
          {overview?.queues.map((q) => (
            <li key={q.queue_id} className="rounded border border-border p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  {q.doctor_name ?? t("common.unassigned")}
                </span>
                <span
                  className={`rounded px-2 py-0.5 text-xs ${
                    q.is_open
                      ? "bg-green-100 text-green-800"
                      : "bg-gray-100 text-gray-700"
                  }`}
                >
                  {q.is_open ? t("hod.queueStatus.open") : t("hod.queueStatus.closed")}
                </span>
              </div>
              <p className="mt-1 text-muted-foreground">
                {t("hod.ui.waitingCountWaitingValue", {
                  waiting_count: q.waiting_count,
                  value: q.now_serving
                    ? translate("hod.msg.nowServingNowServing", undefined, { now_serving: q.now_serving })
                    : (q.completed_count ?? 0) > 0
                      ? ` · ${t("hod.completedTodayInline", { count: q.completed_count ?? 0 })}`
                      : ` · ${t("hod.noneCalledYet")}`,
                })}
                {q.now_serving && (q.completed_count ?? 0) > 0
                  ? ` · ${t("hod.completedInline", { count: q.completed_count ?? 0 })}`
                  : ""}
              </p>
              <QueueHandOver queue={q} others={overview.queues} onDone={() => void load()} />
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-xl font-semibold">{t("hod.ui.indentsAwaitingYourApprovalCount", { count: approvals.length })}</h2>
          <Link href="/inventory?tab=indents" className="text-sm underline">
            {t("hod.openIndentsToApprove")}
          </Link>
        </div>
        <p className="text-sm text-muted-foreground">{t("hod.ui.approvalIsADepartmentalBudgetDecision")}</p>
        {approvals.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("hod.nothingWaiting")}</p>
        ) : (
          <ul className="space-y-2">
            {approvals.map((a) => (
              <li key={a.indent_id} className="rounded border border-border p-3 text-sm">
                <p className="font-medium">{t("hod.ui.countItemValue", { count: a.items.length, value: a.items.length === 1 ? "" : "s" })}</p>
                <ul className="mt-1 text-muted-foreground">
                  {a.items.map((item) => (
                    <li key={item.item_id}>
                      {item.item_name ?? t("hod.ui.unnamedItem")} — {item.quantity_requested}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">{t("hod.ui.outstandingLabWorkCount", { count: labOrders.length })}</h2>
        {labOrders.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("hod.nothingOutstanding")}
          </p>
        ) : (
          <div className="surface-card overflow-hidden">
            <table className="min-w-full border-collapse text-sm">
              <thead className="bg-muted">
                <tr>
                  <th className="px-4 py-3 text-left">{t("lab.col.accession")}</th>
                  <th className="px-4 py-3 text-left">{t("lab.col.test")}</th>
                  <th className="px-4 py-3 text-left">{t("common.status")}</th>
                  <th className="px-4 py-3 text-left">{t("hod.col.ordered")}</th>
                  <th className="px-4 py-3 text-right">{t("hod.ui.estMinutes")}</th>
                </tr>
              </thead>
              <tbody>
                {labOrders.map((o) => {
                  const badge = formatLabStatus(o.status, t);
                  const elapsed = o.elapsed_minutes ?? Math.max(0, Math.floor((nowMs - new Date(o.created_at).getTime()) / 60_000));
                  const overdue = o.is_overdue ?? elapsed > (o.estimated_minutes ?? 24 * 60);
                  return (
                    <tr
                      key={o.lab_order_item_id}
                      className={`border-b border-border last:border-none ${overdue ? "bg-red-50/50" : ""}`}
                    >
                      <td className="px-4 py-3 font-mono text-xs">{o.accession_number}</td>
                      <td className="px-4 py-3">{o.test_name}</td>
                      <td className="px-4 py-3">
                        <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${badge.tone}`}>
                          {badge.label}
                        </span>
                        {overdue ? (
                          <span className="ml-2 inline-block rounded bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800">
                            {t("hod.overdueWithDuration", {
                              duration: formatDurationMinutes(elapsed, locale),
                            })}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        {formatDateTime(o.created_at, user!.facility.timezone)}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {o.estimated_minutes ?? "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

        </>
      ) : null}

      <RosterManager
        departmentId={department.id}
        today={facilityToday(user!.facility.timezone)}
      />
    </div>
  );
}
