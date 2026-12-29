"use client";

/**
 * One doctor's queue on the department dashboard, with what its head can do:
 * pause or resume it, move one waiting patient, or hand the whole queue to a
 * colleague. The server had all three; the page showed counts only (HOD bug
 * sheet, 29 Dec 2026, bugs 29 and 30).
 */
import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { toast } from "@/components/ui/toast";
import { ApiError } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

import { handOverQueue, moveWaitingPatient, setQueueOpen } from "./api";
import type { HodQueueSummary, HodWaitingPatient } from "./types";

/** Longer lists start closed, so one busy doctor doesn't fill the page. */
const LIST_OPEN_UP_TO = 5;

function WaitingPatientText({ patient }: { patient: HodWaitingPatient }) {
  const { t } = useLocale();
  return (
    <span className="min-w-0">
      <span className="font-medium">{patient.token_display}</span>
      {" · "}
      {patient.patient_name ?? t("common.patient")}
      {patient.priority !== "normal" ? (
        <span className="ml-2 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-900">
          {t(`priority.${patient.priority}` as MessageKey)}
        </span>
      ) : null}
      <span className="block text-xs text-muted-foreground">{patient.patient_identifier ?? "—"}</span>
    </span>
  );
}

export function QueueCard({
  queue,
  others,
  onDone,
}: {
  queue: HodQueueSummary;
  others: HodQueueSummary[];
  onDone: () => void;
}) {
  const { t } = useLocale();
  const waiting = queue.waiting ?? [];
  const [listOpen, setListOpen] = useState(waiting.length <= LIST_OPEN_UP_TO);
  // "all" hands the queue over; a patient moves only that patient.
  const [moving, setMoving] = useState<"all" | HodWaitingPatient | null>(null);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const doctor = queue.doctor_name ?? t("common.unassigned");
  const covering = others.filter((other) => other.is_open && other.queue_id !== queue.queue_id);
  const chosen = covering.find((other) => other.queue_id === target);
  const listId = `hod-waiting-${queue.queue_id}`;

  function startMove(what: "all" | HodWaitingPatient) {
    setTarget("");
    setError(null);
    setMoving(what);
  }

  async function run(action: () => Promise<string>, failed: MessageKey, inDialog: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      toast.success(await action());
      setMoving(null);
      onDone();
    } catch (reason) {
      const message = reason instanceof ApiError ? reason.message : t(failed);
      if (inDialog) setError(message);
      else toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  const changeOpen = () =>
    void run(
      async () => {
        await setQueueOpen(queue.queue_id, !queue.is_open);
        return t(queue.is_open ? "hod.queuePausedToast" : "hod.queueResumedToast", { doctor });
      },
      "hod.queueChangeFailed",
      false,
    );

  const confirmMove = () => {
    if (!chosen || !moving) return;
    const to = chosen.doctor_name ?? t("common.unassigned");
    void run(
      async () => {
        if (moving === "all") {
          const { moved } = await handOverQueue(queue.queue_id, chosen.queue_id);
          return t(moved === 1 ? "hod.handedOverOne" : "hod.handedOverMany", { count: moved, to, from: doctor });
        }
        await moveWaitingPatient(moving.token_id, chosen.queue_id);
        return t("hod.patientMoved", { token: moving.token_display, to });
      },
      moving === "all" ? "hod.handOverFailed" : "hod.moveFailed",
      true,
    );
  };

  return (
    <li className="rounded border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{doctor}</span>
        <span
          className={`rounded px-2 py-0.5 text-xs ${
            queue.is_open ? "bg-green-100 text-green-800" : "bg-amber-100 text-amber-900"
          }`}
        >
          {queue.is_open ? t("hod.queueStatus.open") : t("hod.queueStatus.paused")}
        </span>
      </div>
      <p className="mt-1 text-muted-foreground">
        {[
          t("hod.waitingInline", { count: queue.waiting_count }),
          queue.now_serving
            ? t("hod.nowServingInline", { token: queue.now_serving })
            : (queue.completed_count ?? 0) > 0
              ? null
              : t("hod.noneCalledYet"),
          (queue.completed_count ?? 0) > 0
            ? t("hod.completedTodayInline", { count: queue.completed_count ?? 0 })
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {!queue.is_open ? <p className="mt-1 text-xs text-muted-foreground">{t("hod.queuePausedNote")}</p> : null}

      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="small" variant="outlined" disabled={busy} onClick={changeOpen}>
          {queue.is_open ? t("hod.pauseQueue") : t("hod.resumeQueue")}
        </Button>
        {waiting.length > 0 ? (
          <Button size="small" variant="outlined" disabled={busy} onClick={() => startMove("all")}>
            {t("hod.handOverQueue")}
          </Button>
        ) : null}
      </div>

      {waiting.length > 0 ? (
        <div className="mt-3 border-t border-border pt-2">
          <button
            type="button"
            className="text-xs font-medium underline"
            aria-expanded={listOpen}
            aria-controls={listId}
            onClick={() => setListOpen((open) => !open)}
          >
            {t(listOpen ? "hod.hideWaitingPatients" : "hod.showWaitingPatients", { count: waiting.length })}
          </button>
          <ul id={listId} hidden={!listOpen} className="mt-1 max-h-72 divide-y divide-border overflow-y-auto">
            {waiting.map((patient) => (
              <li key={patient.token_id} className="flex items-center justify-between gap-3 py-2">
                <WaitingPatientText patient={patient} />
                <Button
                  size="small"
                  variant="text"
                  disabled={busy}
                  aria-label={t("hod.moveTokenLabel", { token: patient.token_display })}
                  onClick={() => startMove(patient)}
                >
                  {t("hod.movePatient")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <Modal
        open={moving !== null}
        onClose={() => setMoving(null)}
        disableClose={busy}
        title={moving === "all" ? t("hod.handOverTitle", { doctor }) : t("hod.moveTitle")}
        actions={
          <>
            <Button variant="outlined" disabled={busy} onClick={() => setMoving(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="contained" disabled={busy || !chosen} onClick={confirmMove}>
              {moving === "all" ? t("hod.handOverAction") : t("hod.moveAction")}
            </Button>
          </>
        }
      >
        <div className="space-y-4 text-sm">
          {error ? (
            <p role="alert" className="rounded-md bg-danger-muted p-3 text-danger">{error}</p>
          ) : null}
          {covering.length === 0 ? (
            <p>{t("hod.noCoveringDoctor")}</p>
          ) : (
            <label className="block space-y-1">
              <span className="text-muted-foreground">{t("hod.moveTo")}</span>
              <select
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                className="w-full rounded-md border border-border bg-background px-3 py-2"
              >
                <option value="">{t("hod.chooseDoctor")}</option>
                {covering.map((other) => (
                  <option key={other.queue_id} value={other.queue_id}>
                    {other.doctor_name ?? t("common.unassigned")} · {t("hod.waitingInline", { count: other.waiting_count })}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div>
            <p className="font-medium">
              {moving === "all" ? t("hod.patientsWhoMove", { count: waiting.length }) : t("hod.patientWhoMoves")}
            </p>
            <ul className="mt-1 max-h-64 divide-y divide-border overflow-y-auto rounded border border-border px-3">
              {(moving === "all" ? waiting : moving ? [moving] : []).map((patient) => (
                <li key={patient.token_id} className="py-2">
                  <WaitingPatientText patient={patient} />
                </li>
              ))}
            </ul>
          </div>
          <p className="text-muted-foreground">
            {moving === "all" ? t("hod.handOverNote", { doctor }) : t("hod.moveNote")}
          </p>
        </div>
      </Modal>
    </li>
  );
}
