"use client";

/**
 * Housekeeping: open cleaning tasks, urgent first then oldest first. A bed
 * turnover arrives on its own when a patient is discharged or transferred;
 * marking it done (linen changed, mattress and surfaces disinfected) returns
 * the bed to the vacant pool. Linen stripped during the clean can be sent to
 * the laundry from the same form.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { ApiError, formatDateTime, newIdempotencyKey } from "@/lib/api";
import { formatDurationMinutes } from "@/lib/format-duration";
import { useLocale } from "@/lib/i18n";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { useAuth } from "@/providers/auth-provider";
import { getWardLocations, type WardLocation } from "@/lib/wardLocations";

import {
  MANUAL_TASK_TYPES,
  cancelTask,
  completeTask,
  listTasks,
  raiseTask,
  startTask,
  verifyTask,
  type HousekeepingTask,
  type Priority,
  type TaskStatus,
  type TaskType,
} from "./api";

const PRESET_REASONS = [
  "Morning shift sanitization",
  "Post-procedure floor & surface wipe",
  "Bed linen replacement",
  "Isolation room deep disinfection",
] as const;

const STATUS_BADGE: Record<TaskStatus, string> = {
  pending: "bg-amber-100 text-amber-900",
  in_progress: "bg-sky-100 text-sky-900",
  done: "bg-emerald-100 text-emerald-800",
  cancelled: "bg-slate-100 text-slate-600",
};

/** The linen a bed usually gives up; other items go through the Laundry screen. */
const BED_LINEN = ["bed_sheet", "draw_sheet", "pillow_cover", "blanket"] as const;

const CLOSED_PAGE_SIZE = 20;

export function HousekeepingBoard() {
  const { t } = useLocale();
  const { user: currentUser } = useCurrentUser();
  const [state, setState] = useState<"open" | "closed">("open");
  const [wards, setWards] = useState<WardLocation[]>([]);
  const [wardFilterId, setWardFilterId] = useState<string>("");
  const [bedText, setBedText] = useState("");
  // Searched on the server: the finished list is paged, so a bed on page 3
  // could not be found by filtering what is on screen.
  const [bed, setBed] = useState("");
  const [closedPage, setClosedPage] = useState(1);
  const [hasMoreClosed, setHasMoreClosed] = useState(false);
  const [tasks, setTasks] = useState<HousekeepingTask[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** "Task added", shown under the form that raised it. */
  const [raised, setRaised] = useState<string | null>(null);
  /** The next action: what the last one said is no longer about what is on screen. */
  const quiet = () => {
    setNotice(null);
    setRaised(null);
  };

  useEffect(() => {
    getWardLocations().then(setWards).catch(() => setWards([]));
  }, []);

  useEffect(() => {
    if (bedText.trim() === bed) return;
    const timer = setTimeout(() => {
      setBed(bedText.trim());
      setClosedPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [bedText, bed]);

  const load = useCallback(async () => {
    try {
      if (state === "closed") {
        const fetched = await listTasks("closed", {
          wardId: wardFilterId || undefined,
          bed: bed || undefined,
          limit: CLOSED_PAGE_SIZE + 1,
          offset: (closedPage - 1) * CLOSED_PAGE_SIZE,
        });
        setHasMoreClosed(fetched.length > CLOSED_PAGE_SIZE);
        setTasks(fetched.slice(0, CLOSED_PAGE_SIZE));
      } else {
        setHasMoreClosed(false);
        setTasks(
          await listTasks("open", {
            wardId: wardFilterId || undefined,
            bed: bed || undefined,
          }),
        );
      }
      setError(null);
    } catch (reason) {
      setTasks(null);
      setHasMoreClosed(false);
      setNotice(null);
      setError(reason instanceof ApiError ? reason.message : t("housekeeping.errLoad"));
    }
  }, [state, wardFilterId, bed, closedPage, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const beds = tasks?.filter((task) => task.task_type === "bed_turnover").length ?? 0;

  return (
    <PageShell>
      <PageHeader
        title={t("housekeeping.title")}
        subtitle={t("housekeeping.intro")}
        actions={
          <RefreshButton
            onClick={() => {
              quiet();
              void load();
            }}
            loading={tasks === null && !error}
          />
        }
      />
      <RaiseForm
        wards={wards}
        saved={raised}
        onStartAction={quiet}
        onSaved={(message) => {
          setError(null);
          setRaised(message);
          void load();
        }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => {
              quiet();
              setState("open");
              setClosedPage(1);
            }}
            className={`h-9 rounded-md px-3 text-sm font-medium ${state === "open" ? "bg-primary text-white" : "border border-border bg-card hover:bg-muted"}`}
          >
            {t("housekeeping.openTab")}
          </button>
          <button
            type="button"
            onClick={() => {
              quiet();
              setState("closed");
              setClosedPage(1);
            }}
            className={`h-9 rounded-md px-3 text-sm font-medium ${state === "closed" ? "bg-primary text-white" : "border border-border bg-card hover:bg-muted"}`}
          >
            {t("housekeeping.closedTab")}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={bedText}
          onChange={(e) => setBedText(e.target.value)}
          maxLength={30}
          placeholder={t("housekeeping.searchBed")}
          aria-label={t("housekeeping.searchBed")}
          className="h-9 w-44 rounded-md border border-border bg-card px-2.5 text-sm"
        />
        {wards.length > 0 ? (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{t("housekeeping.filterWard")}</span>
            <select
              value={wardFilterId}
              onChange={(e) => {
                setWardFilterId(e.target.value);
                setClosedPage(1);
              }}
              className="h-9 rounded-md border border-border bg-card px-2.5 text-sm text-foreground"
            >
              <option value="">{t("housekeeping.allWards")}</option>
              {wards.map((w) => (
                <option key={w.ward_id} value={w.ward_id}>
                  {w.ward_name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        </div>
      </div>
      {error ? <p className="text-sm text-danger" role="alert">{error}</p> : null}
      {notice ? <p className="text-sm text-success" role="status">{notice}</p> : null}
      {tasks === null && !error ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
      {tasks && state === "open" ? <p className="text-sm">{t("housekeeping.summary", { total: tasks.length, beds })}</p> : null}
      {tasks && tasks.length === 0 ? <p className="text-sm text-muted-foreground">{bed ? t("housekeeping.noneForBed", { bed }) : t("housekeeping.empty")}</p> : null}
      {tasks && tasks.length ? (
        <ul className="space-y-2">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              currentUserId={currentUser?.id ?? null}
              onStartAction={quiet}
              onChanged={(msg) => {
                setError(null);
                setNotice(msg);
                void load();
              }}
            />
          ))}
        </ul>
      ) : null}
      {state === "closed" && (closedPage > 1 || hasMoreClosed) ? (
        <div className="flex items-center justify-between pt-2 text-sm">
          <button
            type="button"
            disabled={closedPage <= 1}
            onClick={() => setClosedPage((p) => Math.max(1, p - 1))}
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {t("common.previous")}
          </button>
          <span className="text-xs text-muted-foreground">
            {t("housekeeping.pageNumber", { page: closedPage })}
          </span>
          <button
            type="button"
            disabled={!hasMoreClosed}
            onClick={() => setClosedPage((p) => p + 1)}
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {t("common.next")}
          </button>
        </div>
      ) : null}
    </PageShell>
  );
}

function RaiseForm({
  wards,
  saved,
  onStartAction,
  onSaved,
}: {
  wards: WardLocation[];
  saved: string | null;
  onStartAction: () => void;
  onSaved: (message: string) => void;
}) {
  const { t } = useLocale();
  const [wardId, setWardId] = useState("");
  const [bedId, setBedId] = useState("");
  const [taskType, setTaskType] = useState<TaskType>("routine_clean");
  const [priority, setPriority] = useState<Priority>("routine");
  const [isolationProtocol, setIsolationProtocol] = useState(false);
  const [notes, setNotes] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const beds = wards.find((ward) => ward.ward_id === wardId)?.beds ?? [];

  const needsNotes = taskType === "other";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    onStartAction();
    // Say what is missing rather than ignoring the click (QA Dec 2026).
    if (!wardId) {
      setError(t("housekeeping.errChooseWard"));
      return;
    }
    const cleanNotes = notes.trim();
    if (needsNotes && !cleanNotes) {
      setError(t("housekeeping.errNotesRequired"));
      return;
    }
    if (cleanNotes && cleanNotes.length < 3) {
      setError(t("housekeeping.errNotesTooShort"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await raiseTask(
        {
          ward_id: wardId,
          bed_id: bedId || null,
          task_type: taskType,
          priority,
          notes: cleanNotes || null,
          isolation_protocol: isolationProtocol,
        },
        key,
      );
      const message = t("housekeeping.taskAddedNotice", {
        type: t(`housekeeping.type.${created.task_type}` as "housekeeping.type.other"),
        ward: created.ward_name ?? "",
        bed: created.bed_number ? ` · ${t("housekeeping.bedLabel", { bed: created.bed_number })}` : "",
      });
      setNotes("");
      setBedId("");
      setWardId("");
      setIsolationProtocol(false);
      setKey(newIdempotencyKey());
      onSaved(message);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("housekeeping.errSave"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-3 rounded border border-border p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
      <p className="font-medium sm:col-span-2 lg:col-span-4">{t("housekeeping.raiseTitle")}</p>
      <label>
        <span className="text-muted-foreground">{t("housekeeping.ward")}</span>
        <select value={wardId} onChange={(e) => { setWardId(e.target.value); setBedId(""); }} className="mt-1 w-full rounded-md border border-border px-2 py-1.5">
          <option value="">—</option>
          {wards.map((ward) => <option key={ward.ward_id} value={ward.ward_id}>{ward.ward_name}</option>)}
        </select>
      </label>
      <label>
        <span className="text-muted-foreground">{t("housekeeping.bed")}</span>
        <select value={bedId} onChange={(e) => setBedId(e.target.value)} disabled={!wardId}
          className="mt-1 w-full rounded-md border border-border px-2 py-1.5">
          <option value="">{t("housekeeping.wholeWard")}</option>
          {beds.map((bed) => <option key={bed.bed_id} value={bed.bed_id}>{bed.bed_number}</option>)}
        </select>
      </label>
      <label>
        <span className="text-muted-foreground">{t("housekeeping.taskType")}</span>
        <select value={taskType} onChange={(e) => setTaskType(e.target.value as TaskType)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5">
          {MANUAL_TASK_TYPES.map((type) => (
            <option key={type} value={type}>{t(`housekeeping.type.${type}` as "housekeeping.type.other")}</option>
          ))}
        </select>
      </label>
      <label>
        <span className="text-muted-foreground">{t("housekeeping.priority")}</span>
        <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5">
          <option value="routine">{t("housekeeping.priority.routine")}</option>
          <option value="urgent">{t("housekeeping.priority.urgent")}</option>
        </select>
      </label>
      <label className="sm:col-span-2 lg:col-span-4">
        <span className="text-muted-foreground">{t("housekeeping.notes")}</span>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500}
          className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
      </label>
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-4">
        <span className="text-xs text-muted-foreground">{t("housekeeping.presetReasons")}:</span>
        {PRESET_REASONS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => setNotes(preset)}
            className="rounded-full border border-border px-2.5 py-0.5 text-xs hover:bg-muted"
          >
            {preset}
          </button>
        ))}
        <label className="ml-auto flex items-center gap-1.5 text-xs">
          <input
            type="checkbox"
            checked={isolationProtocol}
            onChange={(e) => setIsolationProtocol(e.target.checked)}
          />
          {t("housekeeping.isolationProtocol")}
        </label>
      </div>
      {bedId && (isolationProtocol || taskType === "terminal_clean") ? (
        <p className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-4">{t("housekeeping.holdsBed")}</p>
      ) : null}
      <div className="sm:col-span-2 lg:col-span-4">
        <button type="submit" disabled={busy}
          className="rounded-md bg-primary px-3 py-1.5 font-medium text-white disabled:opacity-50">
          {t("housekeeping.raise")}
        </button>
      </div>
      {error ? <p className="text-sm text-danger sm:col-span-2 lg:col-span-4" role="alert">{error}</p> : null}
      {saved ? <p className="text-sm text-success sm:col-span-2 lg:col-span-4" role="status">{saved}</p> : null}
    </form>
  );
}

function TaskRow({
  task,
  currentUserId,
  onStartAction,
  onChanged,
}: {
  task: HousekeepingTask;
  currentUserId: string | null;
  onStartAction: () => void;
  onChanged: (notice: string) => void;
}) {
  const { t, locale } = useLocale();
  const { user } = useAuth();
  const userRoles = user?.roles ?? (user?.role ? [user.role] : []);
  const canCancel = userRoles.some((r) => ["nurse", "admin", "supervisor", "hod"].includes(r));
  const canVerifyRole = userRoles.some((r) => ["supervisor", "admin", "hod"].includes(r));
  const isSelfCompleter = Boolean(currentUserId && task.completed_by && currentUserId === task.completed_by);
  const awaitingVerification = task.status === "done" && Boolean(task.isolation_protocol) && !task.verified_at;
  const isOpen = task.status === "pending" || task.status === "in_progress";
  const strict = task.task_type === "bed_turnover" || task.task_type === "terminal_clean";
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!isOpen) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [isOpen]);
  const elapsedMin = Math.max(
    0,
    Math.floor((nowMs - new Date(task.requested_at).getTime()) / 60000),
  );
  const slaBreached = isOpen && task.task_type === "bed_turnover" && elapsedMin > 45;
  const slaWarning = isOpen && task.task_type === "bed_turnover" && elapsedMin > 30 && !slaBreached;
  const [mode, setMode] = useState<"" | "complete" | "cancel">("");
  const [cleaner, setCleaner] = useState(task.assigned_to_name ?? "");
  const [checks, setChecks] = useState({ linen_changed: false, mattress_disinfected: false, surfaces_disinfected: false, waste_removed: false });
  const [linen, setLinen] = useState<Partial<Record<(typeof BED_LINEN)[number], string>>>({});
  const [linenInfected, setLinenInfected] = useState(false);
  const [notes, setNotes] = useState("");
  const [reason, setReason] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const linenItems = BED_LINEN.map((item_type) => ({ item_type, quantity: Number((linen[item_type] ?? "").trim() || "0") }))
    .filter((line) => line.quantity !== 0);
  const linenValid = linenItems.every((line) => Number.isInteger(line.quantity) && line.quantity > 0);
  const ready = !strict || (checks.linen_changed && checks.mattress_disinfected && checks.surfaces_disinfected);

  async function run(action: () => Promise<unknown>, done: string, needsCleaner = false) {
    if (busy) return;
    onStartAction();
    if (needsCleaner && !cleaner.trim()) {
      // Cleaners have no login: without a name nobody can tell who cleaned the bed.
      setError(t("housekeeping.errCleanerRequired"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await action();
      setKey(newIdempotencyKey());
      setMode("");
      onChanged(done);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("housekeeping.errSave"));
    } finally {
      setBusy(false);
    }
  }

  const checkLabels: [keyof typeof checks, string][] = [
    ["linen_changed", t("housekeeping.linenChanged")],
    ["mattress_disinfected", t("housekeeping.mattressDisinfected")],
    ["surfaces_disinfected", t("housekeeping.surfacesDisinfected")],
    ["waste_removed", t("housekeeping.wasteRemoved")],
  ];

  return (
    <li className={`rounded border p-3 text-sm ${task.priority === "urgent" && isOpen ? "border-amber-400" : "border-border"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">
            {task.ward_name} · {task.bed_number ? t("housekeeping.bedLabel", { bed: task.bed_number }) : t("housekeeping.wholeWardShort")}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(`housekeeping.type.${task.task_type}` as "housekeeping.type.other")}
            {" · "}
            {task.source === "manual" && task.requested_by_name
              ? t("housekeeping.raisedBy", { name: task.requested_by_name })
              : t(`housekeeping.source.${task.source}` as "housekeeping.source.manual")}
            {" · "}
            {t("housekeeping.requested", { when: formatDateTime(task.requested_at, undefined, locale) })}
          </p>
          {task.notes ? <p className="mt-1 whitespace-pre-line text-xs">{task.notes}</p> : null}
          {task.source !== "manual" && task.requested_by_name ? (
            <p className="text-xs text-muted-foreground">
              {t("housekeeping.raisedBy", { name: task.requested_by_name })}
            </p>
          ) : null}
          {task.assigned_to_name ? (
            <p className="text-xs">{t("housekeeping.cleanerAssigned", { name: task.assigned_to_name })}</p>
          ) : null}
          {task.status === "done" && task.completed_by_name ? (
            <p className="text-xs text-muted-foreground">
              {t("housekeeping.closedBy", { name: task.completed_by_name })}
            </p>
          ) : null}
          {task.status === "done" && task.completed_at ? (
            <p className="text-xs text-muted-foreground">
              {t("housekeeping.done", { when: formatDateTime(task.completed_at, undefined, locale) })}
              {task.linen_batch_id ? (
                <>
                  {" · "}
                  <Link href="/laundry" className="underline text-primary">
                    {t("housekeeping.sentToLaundry")}
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
          {task.isolation_protocol && task.status === "done" && task.verified_at ? (
            <p className="text-xs text-emerald-700">
              {t("housekeeping.verifiedBy", {
                name: task.verified_by_name ?? "—",
                when: formatDateTime(task.verified_at, undefined, locale),
              })}
            </p>
          ) : null}
          {task.status === "cancelled" && task.cancel_reason ? (
            <p className="text-xs text-muted-foreground">{t("housekeeping.cancelledBecause", { reason: task.cancel_reason })}</p>
          ) : null}
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${STATUS_BADGE[task.status]}`}>
            {t(`housekeeping.status.${task.status}` as "housekeeping.status.pending")}
          </span>
          {task.isolation_protocol ? (
            <span className="rounded bg-purple-100 px-2 py-0.5 text-xs font-medium text-purple-900">
              {t("housekeeping.isolationBadge")}
            </span>
          ) : null}
          {awaitingVerification ? (
            <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">
              {t("housekeeping.awaitingVerificationBadge")}
            </span>
          ) : null}
          {slaBreached ? (
            <span className="rounded bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800">
              {t("housekeeping.slaBreachFormatted", { duration: formatDurationMinutes(elapsedMin, locale) })}
            </span>
          ) : slaWarning ? (
            <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
              {t("housekeeping.slaWarningFormatted", { duration: formatDurationMinutes(elapsedMin, locale) })}
            </span>
          ) : null}
          {task.priority === "urgent" ? <span className="text-xs font-medium text-amber-800">{t("housekeeping.priority.urgent")}</span> : null}
        </div>
      </div>
      {awaitingVerification ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {canVerifyRole && !isSelfCompleter ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => verifyTask(task.id, key), t("housekeeping.verifiedNotice"))}
              className="rounded-md bg-emerald-700 px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              {t("housekeeping.verifyIsolationButton")}
            </button>
          ) : (
            <span className="text-xs font-medium text-amber-800">
              {t("housekeeping.selfVerifyBlockedHint")}
            </span>
          )}
        </div>
      ) : null}
      {isOpen ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input value={cleaner} onChange={(e) => setCleaner(e.target.value)} maxLength={120} placeholder={t("housekeeping.cleaner")}
            className="rounded-md border border-border px-2 py-1 text-xs" />
          {task.status === "pending" ? (
            <button type="button" disabled={busy} onClick={() => void run(() => startTask(task.id, cleaner.trim() || null, key), t("housekeeping.startedNotice"), true)}
              className="rounded-md border border-border px-3 py-1 text-xs disabled:opacity-50">{t("housekeeping.start")}</button>
          ) : null}
          <button type="button" onClick={() => setMode(mode === "complete" ? "" : "complete")}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-white">{t("housekeeping.complete")}</button>
          {canCancel ? (
            <button type="button" onClick={() => setMode(mode === "cancel" ? "" : "cancel")} className="text-xs underline">
              {t("housekeeping.cancel")}
            </button>
          ) : null}
        </div>
      ) : null}
      {isOpen && mode === "complete" ? (
        <div className="mt-2 space-y-2 rounded border border-border p-3 text-xs">
          {strict ? <p className="text-muted-foreground">{t("housekeeping.turnoverRule")}</p> : null}
          <div className="flex flex-wrap gap-3">
            {checkLabels.map(([field, label]) => (
              <label key={field} className="flex items-center gap-1.5">
                <input type="checkbox" checked={checks[field]} onChange={(e) => setChecks((c) => ({ ...c, [field]: e.target.checked }))} />
                {label}
              </label>
            ))}
          </div>
          <p className="font-medium">{t("housekeeping.sendLinen")}</p>
          <div className="flex flex-wrap gap-2">
            {BED_LINEN.map((item) => (
              <label key={item} className="flex items-center gap-1">
                {t(`laundry.item.${item}` as "laundry.item.other")}
                <input inputMode="numeric" value={linen[item] ?? ""} onChange={(e) => setLinen((l) => ({ ...l, [item]: e.target.value }))}
                  className="w-14 rounded-md border border-border px-1 py-0.5" />
              </label>
            ))}
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={linenInfected} onChange={(e) => setLinenInfected(e.target.checked)} />
              {t("housekeeping.linenInfected")}
            </label>
          </div>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} placeholder={t("housekeeping.notes")}
            className="w-full rounded-md border border-border px-2 py-1" />
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" disabled={busy || !ready || !linenValid}
              onClick={() => void run(() => completeTask(task.id, {
                assigned_to_name: cleaner.trim() || null, ...checks, notes: notes.trim() || null,
                linen_items: linenItems, linen_infected: linenInfected,
              }, key), t("housekeeping.completedNotice"), true)}
              className="rounded-md bg-primary px-3 py-1 font-medium text-white disabled:opacity-50">{t("common.save")}</button>
            {!ready ? (
              <span className="text-amber-800">{t("housekeeping.saveDisabledTurnoverHint")}</span>
            ) : !linenValid ? (
              <span className="text-danger">{t("housekeeping.saveDisabledLinenHint")}</span>
            ) : null}
          </div>
        </div>
      ) : null}
      {isOpen && mode === "cancel" ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder={t("housekeeping.cancelReason")}
            className="min-w-64 flex-1 rounded-md border border-border px-2 py-1" />
          <button type="button" disabled={busy || !reason.trim()} onClick={() => void run(() => cancelTask(task.id, reason.trim(), key), t("housekeeping.cancelledNotice"))}
            className="rounded-md border border-border px-3 py-1 disabled:opacity-50">{t("housekeeping.confirmCancel")}</button>
        </div>
      ) : null}
      {error ? <p className="mt-1 text-xs text-danger" role="alert">{error}</p> : null}
    </li>
  );
}
