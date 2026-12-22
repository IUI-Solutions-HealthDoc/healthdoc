"use client";

import { fieldsFromError } from "@/lib/field-errors";
import { useState } from "react";

import { getAbhaLink, unlinkAbha, type AbhaLink } from "@/features/admin/api/abdm";
import {
  MATCH_LABELS,
  type PatientSearchRequest,
  type PatientSearchResult,
} from "@/features/receptionist/types";
import { searchPatients } from "@/features/receptionist/api";
import { ApiError } from "@/lib/api";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { AbdmDeliveryJobs } from "@/features/admin/AbdmDeliveryJobs";
import { useLocale } from "@/lib/i18n";

export default function Page() {
  const { t } = useLocale();
  const [uhid, setUhid] = useState("");
  const [abha, setAbha] = useState("");
  const [name, setName] = useState("");
  const [dob, setDob] = useState("");
  const [results, setResults] = useState<PatientSearchResult[]>([]);
  const [selected, setSelected] = useState<PatientSearchResult | null>(null);
  const [link, setLink] = useState<AbhaLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [unlinkReason, setUnlinkReason] = useState("");
  const [jobsRefresh, setJobsRefresh] = useState(0);
  // The fields a refusal is about, so they are marked rather than only named
  // in a banner (QA 17 Oct 2026).
  const [badFields, setBadFields] = useState<Set<string>>(new Set());
  const unlinkReasonValid = unlinkReason.trim().length >= 10;

  async function search(event: React.FormEvent) {
    event.preventDefault();
    const criteria: PatientSearchRequest = {};
    if (uhid.trim()) criteria.uhid = uhid.trim();
    if (abha.trim()) criteria.abha_number = abha.trim();
    if (name.trim()) criteria.full_name = name.trim();
    if (dob) criteria.dob = dob;
    if (Object.keys(criteria).length === 0) {
      setError(t("admin.abdm.searchCriteriaRequired"));
      setBadFields(new Set(["uhid", "abha_number", "full_name"]));
      return;
    }
    if (criteria.full_name && !criteria.dob) {
      setError(t("admin.abdm.dobRequiredForName"));
      setBadFields(new Set(["dob"]));
      return;
    }
    setBadFields(new Set());

    setBusy(true);
    setError(null);
    setMessage(null);
    setSelected(null);
    setLink(null);
    try {
      const response = await searchPatients(criteria);
      setResults(response.items);
      if (response.items.length === 0) setMessage(t("admin.abdm.noPatientMatch"));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.abdm.patientSearchFailed"));
      setBadFields(fieldsFromError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function inspect(patient: PatientSearchResult) {
    setBusy(true);
    setSelected(patient);
    setLink(null);
    setUnlinkReason("");
    setError(null);
    setMessage(null);
    try {
      setLink(await getAbhaLink(patient.id));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.abdm.linkLoadFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function removeLink() {
    if (!selected || !link?.abha_number || !unlinkReasonValid) return;
    const confirmed = window.confirm(
      t("admin.abdm.unlinkConfirm", {
        abha: link.abha_number,
        name: selected.full_name,
      }),
    );
    if (!confirmed) return;

    setBusy(true);
    setError(null);
    try {
      setLink(await unlinkAbha(selected.id, unlinkReason.trim()));
      setUnlinkReason("");
      setMessage(t("admin.abdm.unlinkSuccess"));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.abdm.unlinkFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageShell>
      <PageHeader
        title={t("admin.abdm.title")}
        subtitle={t("admin.abdm.subtitle")}
        actions={<RefreshButton onClick={() => setJobsRefresh((n) => n + 1)} />}
      />

      <AbdmDeliveryJobs refreshSignal={jobsRefresh} />

      {error ? <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">{error}</p> : null}
      {message ? <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">{message}</p> : null}

      <form onSubmit={search} className="surface-card grid gap-4 p-5 md:grid-cols-2 lg:grid-cols-4">
        <label htmlFor="abdm-search-uhid" className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("field.uhid")}</span>
          <input id="abdm-search-uhid" name="uhid" aria-invalid={badFields.has("uhid") || undefined} className="w-full rounded-md border border-border px-3 py-2" value={uhid} onChange={(event) => setUhid(event.target.value)} />
        </label>
        <label htmlFor="abdm-search-abha" className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("field.abha")}</span>
          <input id="abdm-search-abha" name="abha_number" aria-invalid={badFields.has("abha_number") || undefined} className="w-full rounded-md border border-border px-3 py-2" value={abha} onChange={(event) => setAbha(event.target.value)} />
        </label>
        <label htmlFor="abdm-search-full-name" className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("field.fullName")}</span>
          <input id="abdm-search-full-name" name="full_name" aria-invalid={badFields.has("full_name") || undefined} className="w-full rounded-md border border-border px-3 py-2" value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label htmlFor="abdm-search-dob" className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("field.dob")}</span>
          <input id="abdm-search-dob" name="dob" type="date" aria-invalid={badFields.has("dob") || undefined} className="w-full rounded-md border border-border px-3 py-2" value={dob} onChange={(event) => setDob(event.target.value)} />
        </label>
        <button type="submit" disabled={busy} className="w-fit rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {t("admin.abdm.searchPatients")}
        </button>
      </form>

      {results.length > 0 ? (
        <section className="surface-card overflow-hidden">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-muted/50">
              <tr><th className="p-3">{t("admin.abdm.columnPatient")}</th><th className="p-3">{t("admin.abdm.columnIdentity")}</th><th className="p-3">{t("admin.abdm.columnMobile")}</th><th className="p-3"><span className="sr-only">{t("common.actions")}</span></th></tr>
            </thead>
            <tbody>
              {results.map((patient) => (
                <tr key={patient.id} className="border-b border-border last:border-0">
                  <td className="p-3"><span className="font-medium">{patient.full_name}</span><span className="block text-xs text-muted-foreground">{patient.uhid ?? t("admin.abdm.noUhid")}</span></td>
                  <td className="p-3">{MATCH_LABELS[patient.matched_on] ?? patient.matched_on}</td>
                  <td className="p-3">{patient.mobile_masked ?? "—"}</td>
                  <td className="p-3 text-right"><button type="button" disabled={busy} onClick={() => void inspect(patient)} className="rounded-md border border-border px-3 py-1.5 font-medium disabled:opacity-50">{t("admin.abdm.inspectLink")}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {selected && link ? (
        <section className="surface-card p-5">
          <h2 className="text-lg font-medium">{selected.full_name}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{selected.uhid ?? selected.id}</p>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-md border border-border p-4">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">{t("admin.abdm.linkedAbha")}</p>
              <p className="mt-1 font-medium">{link.abha_number ?? t("admin.abdm.noAbhaLinked")}</p>
            </div>
            {link.abha_number ? <button type="button" disabled={busy || !unlinkReasonValid} onClick={() => void removeLink()} className="rounded-md bg-danger px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{t("admin.abdm.unlinkAbha")}</button> : null}
          </div>
          {link.abha_number ? (
            <label htmlFor="abdm-unlink-reason" className="mt-4 block space-y-1 text-sm">
              <span className="text-muted-foreground">{t("admin.abdm.unlinkReasonLabel")}</span>
              <textarea
                id="abdm-unlink-reason"
                name="unlink_reason"
                className="w-full rounded-md border border-border px-3 py-2"
                rows={2}
                maxLength={500}
                value={unlinkReason}
                onChange={(event) => setUnlinkReason(event.target.value)}
                aria-describedby="unlink-reason-hint"
              />
              <span id="unlink-reason-hint" className="block text-xs text-muted-foreground">{t("admin.abdm.unlinkReasonHint")}</span>
            </label>
          ) : null}
        </section>
      ) : null}
    </PageShell>
  );
}
