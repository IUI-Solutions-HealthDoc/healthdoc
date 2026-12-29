"use client";

/**
 * DPDP governance: the DPO, the grievance register, consent managers.
 *
 * All three tables have existed since migration 0022a and nothing could read or
 * write any of them. That matters more than an ordinary gap: the Act requires a
 * data fiduciary to HAVE a named, published DPO and a working grievance
 * mechanism, and a schema carrying those tables reads — to an assessor, or to
 * the next engineer — as though the hospital has them.
 *
 * The screen's job is to make the true state visible, including when the true
 * state is "nobody has been appointed".
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { ApiError } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

import { GrievanceForm } from "./GrievanceForm";
import { GrievanceReasonDialog, type ReasonTarget } from "./GrievanceReasonDialog";
import { GRIEVANCE_TYPE_KEYS, GRIEVANCE_STATUS_KEYS } from "./labels";
import {
  appointDpo,
  deactivateDpo,
  getActiveDpo,
  listConsentManagers,
  listDpoCandidates,
  listDpoHistory,
  listGrievances,
  transitionGrievance,
} from "./api";
import type { ConsentManager, Dpo, DpoCandidate, Grievance, GrievanceStatus } from "./types";

type TransitionOption = { value: GrievanceStatus; labelKey: MessageKey };

function statusTone(status: string): string {
  if (status === "resolved" || status === "closed") return "bg-green-100 text-green-800";
  if (status === "escalated_dpb") return "bg-red-100 text-red-800";
  if (status === "under_review") return "bg-blue-100 text-blue-800";
  return "bg-amber-100 text-amber-900";
}

/** Overdue is a fact about the SLA, not a styling choice. */
function isOverdue(grievance: Grievance): boolean {
  if (grievance.status === "resolved" || grievance.status === "closed") return false;
  return new Date(grievance.due_at).getTime() < Date.now();
}

function isReachableContact(contact: string): boolean {
  if (/[^@\s]+@[^@\s]+\.[A-Za-z]{2,}/.test(contact)) return true;
  return (contact.match(/\+?\d[\d ()-]{8,}\d/g) ?? []).some((m) => {
    const digits = m.replace(/\D/g, "").length;
    return digits >= 10 && digits <= 13;
  });
}

export function DpdpGovernance() {
  const { t, locale } = useLocale();
  const dateLocale = locale === "hi" ? "hi-IN" : "en-IN";
  const { user, loading: sessionLoading } = useCurrentUser();
  const isAdmin = (user?.roles ?? []).includes("admin");

  const nextStatus = useMemo(
    (): Record<GrievanceStatus, readonly TransitionOption[]> => ({
      pending: [
        { value: "under_review", labelKey: "dpdp.grievance.action.under_review" },
        { value: "escalated_dpb", labelKey: "dpdp.grievance.action.escalated_dpb" },
      ],
      under_review: [
        { value: "resolved", labelKey: "dpdp.grievance.action.resolved" },
        { value: "escalated_dpb", labelKey: "dpdp.grievance.action.escalated_dpb" },
      ],
      escalated_dpb: [{ value: "resolved", labelKey: "dpdp.grievance.action.resolved" }],
      resolved: [{ value: "closed", labelKey: "dpdp.grievance.action.closed" }],
      closed: [],
    }),
    [],
  );

  const [dpo, setDpo] = useState<Dpo | null>(null);
  const [dpoMissing, setDpoMissing] = useState(false);
  const [history, setHistory] = useState<Dpo[]>([]);
  const [grievances, setGrievances] = useState<Grievance[]>([]);
  const [managers, setManagers] = useState<ConsentManager[]>([]);
  const [staff, setStaff] = useState<DpoCandidate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [reasonFor, setReasonFor] = useState<{ grievance: Grievance; target: ReasonTarget } | null>(null);

  const [appointee, setAppointee] = useState("");
  const [publishContact, setPublishContact] = useState(false);
  const [contact, setContact] = useState("");

  const load = useCallback(async () => {
    if (sessionLoading) return;
    try {
      const [dpoResult, historyResult, grievanceResult, managerResult, candidates] = await Promise.all([
        getActiveDpo(),
        listDpoHistory(),
        listGrievances(),
        listConsentManagers(),
        // Only an admin appoints; names on the register come with each record.
        isAdmin ? listDpoCandidates() : Promise.resolve([]),
      ]);

      setDpo(dpoResult);
      setDpoMissing(dpoResult === null);
      setHistory(historyResult);
      setGrievances(grievanceResult);
      setManagers(managerResult);
      setStaff(candidates);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("dpdp.loadFailed"));
    }
  }, [isAdmin, sessionLoading, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, failure: string, done?: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      await load();
      if (done) setNotice(done);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : failure);
    } finally {
      setBusy(false);
    }
  };

  // Same rule as the server: the published contact must reach someone.
  const contactUnreachable = publishContact && contact.trim() !== "" && !isReachableContact(contact);

  const submitAppointment = () =>
    act(
      () =>
        appointDpo({
          user_id: appointee,
          // Recorded when there is a sitting DPO, so succession is a handover
          // rather than the previous appointment quietly disappearing.
          replaces_dpo_id: dpo?.id ?? null,
          contact_published: publishContact,
          published_contact: publishContact ? contact.trim() : null,
        }).then(() => {
          setAppointee("");
          setContact("");
          setPublishContact(false);
        }),
      t("dpdp.dpoAppointFailed"),
      t("dpdp.dpoAppointedNotice"),
    );

  const applyTransition = (grievance: Grievance, target: GrievanceStatus, text: string | null) =>
    act(
      () =>
        transitionGrievance(grievance.id, {
          status: target,
          resolution: target === "resolved" ? text : null,
          escalation_reason: target === "escalated_dpb" ? text : null,
          assigned_to: null,
        }).then(() => setReasonFor(null)),
      t("dpdp.grievanceUpdateFailed"),
      t("dpdp.grievanceUpdated", { number: grievance.grievance_number }),
    );

  const submitTransition = (grievance: Grievance, target: GrievanceStatus) => {
    // Resolving and escalating need a written reason.
    if (target === "resolved" || target === "escalated_dpb") setReasonFor({ grievance, target });
    else void applyTransition(grievance, target, null);
  };

  return (
    <PageShell>
      <PageHeader title={t("dpdp.title")} subtitle={t("dpdp.subtitle")} />

      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">{notice}</p>
      ) : null}
      {reasonFor ? (
        <GrievanceReasonDialog
          key={`${reasonFor.grievance.id}-${reasonFor.target}`}
          number={reasonFor.grievance.grievance_number}
          target={reasonFor.target}
          busy={busy}
          onClose={() => setReasonFor(null)}
          onSubmit={(text) => void applyTransition(reasonFor.grievance, reasonFor.target, text)}
        />
      ) : null}

      {/* ------------------------------------------------------------ DPO */}
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">{t("dpdp.dpoSection")}</h2>

        {dpoMissing ? (
          <p className="rounded border border-warning p-3 text-sm">{t("dpdp.dpoMissingWarning")}</p>
        ) : null}

        {dpo ? (
          <div className="rounded border border-border p-4 text-sm">
            <p className="font-medium">{dpo.user_name ?? "—"}</p>
            <p className="mt-1 text-muted-foreground">
              {t("dpdp.dpoAppointed", { date: new Date(dpo.appointed_at).toLocaleDateString(dateLocale) })}
            </p>
            {dpo.contact_published ? (
              <p className="mt-1">{t("dpdp.dpoPublishedContact", { contact: dpo.published_contact ?? "" })}</p>
            ) : (
              <p className="mt-1 text-warning">{t("dpdp.dpoContactNotPublished")}</p>
            )}
            {isAdmin ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void act(() => deactivateDpo(dpo.id), t("dpdp.dpoStandDownFailed"))}
                className="mt-3 rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
              >
                {t("dpdp.dpoStandDown")}
              </button>
            ) : null}
          </div>
        ) : null}

        {isAdmin ? (
          <div className="rounded border border-border p-4">
            <h3 className="text-base font-semibold">
              {dpo ? t("dpdp.dpoAppointSuccessor") : t("dpdp.dpoAppoint")}
            </h3>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label htmlFor="dpdp-dpo-officer" className="text-sm">
                <span className="block text-muted-foreground">{t("dpdp.dpoOfficer")}</span>
                <select
                  id="dpdp-dpo-officer"
                  name="dpo_user_id"
                  className="mt-1 w-full rounded border border-gray-300 p-2"
                  value={appointee}
                  onChange={(e) => setAppointee(e.target.value)}
                >
                  <option value="">{t("dpdp.dpoSelectStaff")}</option>
                  {staff.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.designation ? `${candidate.full_name} · ${candidate.designation}` : candidate.full_name}
                    </option>
                  ))}
                </select>
              </label>
              <label htmlFor="dpdp-dpo-contact" className="text-sm">
                <span className="block text-muted-foreground">{t("dpdp.dpoPublishedContactLabel")}</span>
                <input
                  id="dpdp-dpo-contact"
                  name="dpo_published_contact"
                  className="mt-1 w-full rounded border border-gray-300 p-2"
                  placeholder={t("dpdp.dpoContactPlaceholder")}
                  value={contact}
                  onChange={(e) => {
                    setContact(e.target.value);
                    // Typing a contact means it should be published; the box
                    // was greyed out until the tick below it was found.
                    setPublishContact(e.target.value.trim() !== "");
                  }}
                  aria-invalid={contactUnreachable}
                />
                {contactUnreachable ? (
                  <span className="text-xs text-danger">{t("admin.ui.includeAnEmailAddressOrA")}</span>
                ) : null}
              </label>
            </div>
            <label htmlFor="dpdp-dpo-publish" className="mt-3 flex items-center gap-2 text-sm">
              <input
                id="dpdp-dpo-publish"
                name="dpo_contact_published"
                type="checkbox"
                checked={publishContact}
                onChange={(e) => {
                  setPublishContact(e.target.checked);
                  if (!e.target.checked) setContact("");
                }}
              />
              {/* The server refuses both halves of the mismatch, so the form
                  keeps them in step rather than letting a 422 explain it. */}
              {t("dpdp.dpoPublishContact")}
            </label>
            <button
              type="button"
              disabled={busy || !appointee || (publishContact && (!contact.trim() || contactUnreachable))}
              onClick={() => void submitAppointment()}
              className="mt-4 rounded bg-blue-700 px-4 py-2 text-sm text-white disabled:bg-gray-300"
            >
              {dpo ? t("dpdp.dpoAppointSuccessorButton") : t("dpdp.dpoAppointButton")}
            </button>
          </div>
        ) : null}

        {history.length > 1 ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">
              {t("dpdp.dpoHistory", { count: history.length })}
            </summary>
            <ul className="mt-2 space-y-1">
              {history.map((entry) => (
                <li key={entry.id} className="text-muted-foreground">
                  {t("dpdp.dpoHistoryEntry", {
                    name: entry.user_name ?? "—",
                    date: new Date(entry.appointed_at).toLocaleDateString(dateLocale),
                    current: entry.is_active ? t("dpdp.dpoCurrentSuffix") : "",
                  })}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      {/* ----------------------------------------------------- grievances */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold">{t("dpdp.grievancesSection", { count: grievances.length })}</h2>
          {isAdmin && !recording ? (
            <button
              type="button"
              onClick={() => { setNotice(null); setRecording(true); }}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
            >
              {t("dpdp.grievanceRecord")}
            </button>
          ) : null}
        </div>
        {recording ? (
          <GrievanceForm
            onCancel={() => setRecording(false)}
            onSaved={(saved) => {
              setRecording(false);
              setNotice(t("dpdp.grievanceRecorded", { number: saved.grievance_number }));
              void load();
            }}
          />
        ) : null}
        {grievances.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("dpdp.grievancesEmpty")}</p>
        ) : (
          <ul className="space-y-2">
            {grievances.map((grievance) => (
              <li
                key={grievance.id}
                className={`rounded border p-3 text-sm ${
                  isOverdue(grievance) ? "border-danger" : "border-border"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">{grievance.grievance_number}</span>
                    <span className="text-muted-foreground">
                      {" "}
                      · {grievance.grievance_type in GRIEVANCE_TYPE_KEYS ? t(GRIEVANCE_TYPE_KEYS[grievance.grievance_type]) : grievance.grievance_type.replaceAll("_", " ")}
                    </span>
                  </div>
                  <span className={`rounded px-2 py-0.5 text-xs ${statusTone(grievance.status)}`}>
                    {grievance.status in GRIEVANCE_STATUS_KEYS ? t(GRIEVANCE_STATUS_KEYS[grievance.status]) : grievance.status.replaceAll("_", " ")}
                  </span>
                </div>

                {grievance.patient_name ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {[grievance.patient_name, grievance.patient_uhid].filter(Boolean).join(" · ")}
                  </p>
                ) : null}
                <p className="mt-1 whitespace-pre-wrap">{grievance.description}</p>

                <p className={`mt-1 text-xs ${isOverdue(grievance) ? "text-danger" : "text-muted-foreground"}`}>
                  {t("dpdp.grievanceDue", { date: new Date(grievance.due_at).toLocaleString(dateLocale) })}
                  {isOverdue(grievance) ? t("dpdp.grievanceOverdue") : ""}
                </p>

                {grievance.resolution ? (
                  <p className="mt-1 text-muted-foreground">
                    {t("dpdp.grievanceResolution", { text: grievance.resolution })}
                  </p>
                ) : null}

                {nextStatus[grievance.status].length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {nextStatus[grievance.status].map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          disabled={busy}
                          onClick={() => submitTransition(grievance, option.value)}
                          className="rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
                        >
                          {t(option.labelKey)}
                        </button>
                      ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ----------------------------------------------- consent managers */}
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">{t("dpdp.consentManagersSection", { count: managers.length })}</h2>
        <p className="text-sm text-muted-foreground">{t("dpdp.consentManagersHint")}</p>
        <p className="rounded border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("dpdp.consentManagersPlatformManaged")}
        </p>

        {managers.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("dpdp.consentManagersEmpty")}</p>
        ) : (
          <ul className="space-y-2">
            {managers.map((manager) => (
              <li key={manager.id} className="rounded border border-border p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">{manager.name}</span>
                    <span className="text-muted-foreground"> · {manager.cm_registration_id}</span>
                  </div>
                  <span
                    className={`rounded px-2 py-0.5 text-xs ${
                      manager.is_active
                        ? "bg-green-100 text-green-800"
                        : "bg-gray-100 text-gray-700"
                    }`}
                  >
                    {manager.is_active ? t("dpdp.consentManagerActive") : t("dpdp.consentManagerInactive")}
                  </span>
                </div>
                {manager.endpoint_url ? (
                  <p className="mt-1 font-mono text-xs text-muted-foreground">
                    {manager.endpoint_url}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </PageShell>
  );
}
