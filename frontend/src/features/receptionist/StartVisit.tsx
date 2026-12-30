"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { ApiError, newIdempotencyKey } from "@/lib/api";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { handPatientToConsent } from "@/features/consent/handoff";
import { canRoleAccessPath } from "@/lib/auth/routes";
import { localToday } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";

import { createVisit, getVisit, issueToken, listQueues } from "./api";
import { DeskCounterSelect } from "./DeskCounterSelect";
import { useDeskCounter } from "./useDeskCounter";
import {
  BED_OCCUPYING_VISIT_TYPES,
  TOKEN_ISSUING_VISIT_TYPES,
  VISIT_TYPE_LABELS,
  type Patient,
  type QueueSummary,
  type QueueToken,
  type Visit,
  type VisitType,
} from "./types";

type VisitPatient = Pick<Patient, "id" | "full_name" | "uhid" | "thid"> &
  Partial<Pick<Patient, "sex" | "dob" | "age_years">>;

const RECEPTION_PRIORITIES = ["normal", "senior_citizen", "pregnant", "follow_up_recall"] as const;

/** The priorities that fit this patient; the server refuses the others too. */
function prioritiesFor(patient: VisitPatient): readonly (typeof RECEPTION_PRIORITIES)[number][] {
  // ISO dates: comparing month-day as text tells whether this year's birthday has passed.
  const today = localToday();
  const age = patient.dob
    ? Number(today.slice(0, 4)) - Number(patient.dob.slice(0, 4)) - (today.slice(5) < patient.dob.slice(5, 10) ? 1 : 0)
    : (patient.age_years ?? null);
  return RECEPTION_PRIORITIES.filter((value) => {
    if (value === "pregnant") return patient.sex !== "male";
    if (value === "senior_citizen") return age === null || age >= 60;
    return true;
  });
}

/** The server's 409 when this patient already has an open visit of this type today. */
function existingOpenVisitId(reason: unknown): string | null {
  if (!(reason instanceof ApiError) || reason.code !== 409) return null;
  if (apiErrorCode(reason.payload) !== "open_visit_exists") return null;
  const payload = reason.payload as { visit_id?: unknown } | undefined;
  return typeof payload?.visit_id === "string" ? payload.visit_id : null;
}

/**
 * Register → visit → token, the rest of the OPD entry point.
 *
 * Registration alone was a dead end: a UHID and nothing else. A visit is what
 * puts the patient into the billing chain (its registration invoice is raised
 * in the same server transaction) and a token is what puts them in front of a
 * doctor.
 */
export function StartVisit({ patient }: { patient: VisitPatient }) {
  const { t } = useLocale();
  const { user } = useAuth();
  const { counter } = useDeskCounter();
  const canAccessBilling = canRoleAccessPath(user?.role ?? null, "/billing");
  const canAccessEmergency = canRoleAccessPath(user?.role ?? null, "/emergency");
  const canAccessIpd = canRoleAccessPath(user?.role ?? null, "/ipd");
  const [queues, setQueues] = useState<QueueSummary[] | null>(null);
  const [queueLoadError, setQueueLoadError] = useState<string | null>(null);
  const [queueLoadFailed, setQueueLoadFailed] = useState(false);
  const [queueId, setQueueId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tokenFailed, setTokenFailed] = useState(false);
  const [reusedVisit, setReusedVisit] = useState(false);
  const [token, setToken] = useState<QueueToken | null>(null);
  const [visit, setVisit] = useState<Visit | null>(null);
  const [priority, setPriority] = useState("normal");
  // Was hardcoded to "opd", so a hospital with wards could not admit anyone
  // from the desk (REC-03). OPD stays the default because it is the common
  // case, not because it was the only one.
  const [visitType, setVisitType] = useState<VisitType>("opd");

  // Keys belong to one patient. The parent also remounts this component per
  // patient, but a key that outlived a patient switch would replay the
  // previous patient's visit onto the new one, so they are dropped here too.
  // A retried click must replay the visit, not open a second one and bill a
  // second registration fee; a token for a different queue or priority is a
  // different request and gets its own key.
  // So is a visit of another type or in another department: the first key
  // would be refused for having been used with different details.
  const keys = useRef<{ patientId: string; made: Map<string, string> } | null>(null);
  if (keys.current?.patientId !== patient.id) {
    keys.current = { patientId: patient.id, made: new Map() };
  }
  function keyFor(...action: string[]): string {
    const scope = action.join("|");
    const made = keys.current!.made;
    let key = made.get(scope);
    if (!key) {
      key = newIdempotencyKey();
      made.set(scope, key);
    }
    return key;
  }

  // Only an outpatient waits for a number to be called. This screen used to
  // run the OPD pipeline for every visit type: it issued a corridor token to
  // admissions and teleconsults, and — because the whole control was rendered
  // only when a queue was open — it refused to create an IPD, day-care,
  // EMERGENCY or teleconsult visit at all on a day nobody had opened one.
  const needsToken = TOKEN_ISSUING_VISIT_TYPES.includes(visitType);

  // Runs once. Depending on `t` re-ran it on a language switch and reset the
  // doctor the desk had already chosen back to the first queue.
  useEffect(() => {
    let cancelled = false;
    listQueues()
      .then((rows) => {
        if (cancelled) return;
        setQueues(rows);
        // Shortest queue first from the server, so the first row is the
        // sensible default — but it stays changeable.
        if (rows.length > 0) setQueueId(rows[0].id);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setQueueLoadFailed(true);
        setQueueLoadError(reason instanceof ApiError ? reason.message : null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function openOrReuseVisit(): Promise<Visit> {
    try {
      // The chosen clinic's department goes with the visit. Without it the
      // server could not tell this was the same patient in the same
      // department again, and a second click opened a second visit, token
      // and registration invoice (QA 15 Dec 2026).
      const department = needsToken ? queues?.find((q) => q.id === queueId)?.department_id : undefined;
      return await createVisit(
        {
          patient_id: patient.id,
          visit_type: visitType,
          ...(department ? { department_id: department } : {}),
          ...(counter ? { reception_counter: counter } : {}),
        },
        keyFor("visit", visitType, department ?? "", counter ?? ""),
      );
    } catch (reason) {
      const existingId = existingOpenVisitId(reason);
      if (!existingId) throw reason;
      const existing = await getVisit(existingId);
      setReusedVisit(true);
      return existing;
    }
  }

  async function start() {
    if (busy || (needsToken && !queueId)) return;
    let visitReady = Boolean(visit);
    setBusy(true);
    setError(null);
    setTokenFailed(false);
    try {
      let activeVisit = visit;
      if (!activeVisit) {
        activeVisit = await openOrReuseVisit();
        setVisit(activeVisit);
        visitReady = true;
      }

      if (!needsToken) return;
      const issued = await issueToken(
        { queue_id: queueId, visit_id: activeVisit.id, priority },
        keyFor("token", activeVisit.id, queueId, priority),
      );
      setToken(issued);
    } catch (reason) {
      if (visitReady) setTokenFailed(true);
      setError(
        reason instanceof ApiError
          ? reason.message
          : visitReady
            ? t("receptionist.errTokenAfterVisit")
            : t("receptionist.errStartVisitRetry"),
      );
    } finally {
      setBusy(false);
    }
  }

  // A visit type that takes no token is finished the moment the visit exists.
  // Keyed on `token || visit`, because waiting for a token that is never
  // coming left the desk staring at the form it had just submitted.
  if (token || (visit && !needsToken)) {
    return (
      <div className="surface-card space-y-3 p-8 text-center">
        <p className="text-sm text-muted-foreground">
          {token ? t("startVisit.tokenIssued") : t("startVisit.visitCreated")}
        </p>
        {token ? (
          <p className="font-mono text-5xl font-bold">{token.token_display}</p>
        ) : (
          <p className="text-2xl font-semibold">{t(`visitType.${visitType}` as "visitType.opd")}</p>
        )}
        <p className="text-sm text-muted-foreground">
          {patient.full_name} · {patient.uhid ?? patient.thid}
        </p>
        {visit && (
          <p className="text-xs text-muted-foreground">
            {t("startVisit.visitNumberShort", { visitNumber: visit.visit_number })}
          </p>
        )}
        <div className="flex flex-wrap justify-center gap-4 pt-2 text-sm">
          {needsToken && (
            <Link href="/receptionist/queue" className="font-medium underline">
              {t("startVisit.viewQueue")}
            </Link>
          )}
          {visitType === "emergency" && canAccessEmergency && (
            <Link href="/emergency" className="font-medium underline">
              {t("startVisit.emergencyDept")}
            </Link>
          )}
          {visitType === "ipd" && canAccessIpd && (
            <Link href="/ipd" className="font-medium underline">
              {t("startVisit.inpatientAdmission")}
            </Link>
          )}
          <Link
            href="/consent"
            onClick={() => handPatientToConsent({ id: patient.id, full_name: patient.full_name, uhid: patient.uhid ?? patient.thid ?? null })}
            className="font-medium underline"
          >
            {t("consent.recordConsent")}
          </Link>
          {canAccessBilling && (
            <Link href="/billing" className="font-medium underline">
              {t("startVisit.openBilling")}
            </Link>
          )}
        </div>
        {!canAccessBilling && (
          <p className="text-xs text-muted-foreground pt-1">{t("startVisit.regInvoiceHint")}</p>
        )}
        {visitType === "emergency" && (
          <p className="text-xs text-muted-foreground">{t("startVisit.directEmergency")}</p>
        )}
        {visitType === "ipd" && (
          <p className="text-xs text-muted-foreground">{t("startVisit.directIpd")}</p>
        )}
        {visitType === "day_care" && (
          <p className="text-xs text-muted-foreground">{t("startVisit.directDayCare")}</p>
        )}
        {visitType === "teleconsult" && (
          <p className="text-xs text-muted-foreground">{t("startVisit.directTeleconsult")}</p>
        )}
      </div>
    );
  }

  return (
    <div className="surface-card space-y-4 p-6">
      <h3 className="text-base font-medium">{t("common.startVisit")}</h3>

      <label className="block space-y-1 text-sm">
        <span className="text-muted-foreground">{t("field.visitType")}</span>
        <select
          name="visit_type"
          className="w-full rounded-md border border-border px-3 py-2"
          value={visitType}
          onChange={(e) => setVisitType(e.target.value as VisitType)}
          disabled={busy || Boolean(visit)}  /* locked once the visit exists */
        >
          {(Object.keys(VISIT_TYPE_LABELS) as VisitType[]).map((type) => (
            <option key={type} value={type}>
              {t(`visitType.${type}` as "visitType.opd")}
            </option>
          ))}
        </select>
        {BED_OCCUPYING_VISIT_TYPES.includes(visitType) && (
          <span className="block text-xs text-muted-foreground">{t("startVisit.bedOccupyingHint")}</span>
        )}
      </label>
      <DeskCounterSelect id="visit-desk-counter" className="block text-sm text-muted-foreground" />
      <p className="text-sm text-muted-foreground">{t("startVisit.counterFlowHint")}</p>

      {visit ? (
        <div className="space-y-1 rounded-md border border-warning/30 bg-warning-muted p-3 text-sm">
          {reusedVisit && <p>{t("startVisit.reusedOpenVisit", { visitNumber: visit.visit_number })}</p>}
          <p>{t("startVisit.visitRetryTokenOnly", { visitNumber: visit.visit_number })}</p>
          {tokenFailed && (
            <p>
              {t("startVisit.tokenRecoveryHint")}{" "}
              <Link href="/receptionist/queue" className="font-medium underline">
                {t("startVisit.visitsAwaitingToken")}
              </Link>
            </p>
          )}
        </div>
      ) : null}

      {needsToken && queues === null && !queueLoadFailed && (
        <p className="text-sm text-muted-foreground">{t("startVisit.loadingQueues")}</p>
      )}

      {needsToken && queueLoadFailed && (
        <p role="alert" className="text-sm text-danger">
          {queueLoadError ?? t("receptionist.errLoadQueuesStartVisit")}
        </p>
      )}

      {!needsToken && (
        <button
          type="button"
          onClick={() => void start()}
          disabled={busy}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {busy ? t("common.loading") : t("receptionist.createVisit")}
        </button>
      )}

      {needsToken && queues !== null && queues.length === 0 && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">
            {t("receptionist.noOpenQueues")}{" "}{t("receptionist.ui.aQueueHasToBeOpened")}</p>
          <Link href="/receptionist/queue" className="inline-block text-sm font-medium underline">
            {t("receptionist.openTodaysQueue")}
          </Link>
        </div>
      )}

      {needsToken && queues !== null && queues.length > 0 && (
        <>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("common.doctor")}</span>
            <select
              name="queue_id"
              className="w-full rounded-md border border-border px-3 py-2"
              value={queueId}
              onChange={(e) => setQueueId(e.target.value)}
              disabled={busy}
            >
              {queues.map((q) => (
                <option key={q.id} value={q.id}>
                  {q.doctor_name ?? t("common.doctor")}
                  {q.room_number ? ` · ${t("receptionist.room", { number: q.room_number })}` : ""}
                  {` · ${t("receptionist.queueOptionWaiting", { waiting: q.waiting_count })}`}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.queuePriority")}</span>
            <select
              name="priority"
              className="w-full rounded-md border border-border px-3 py-2"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
              disabled={busy}
            >
              {prioritiesFor(patient).map((value) => (
                <option key={value} value={value}>
                  {t(`priority.${value}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={() => void start()}
            disabled={busy || !queueId}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy
              ? t("common.loading")
              : visit
                ? t("startVisit.retryToken")
                : t("receptionist.createVisitAndToken")}
          </button>
        </>
      )}

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export default StartVisit;
