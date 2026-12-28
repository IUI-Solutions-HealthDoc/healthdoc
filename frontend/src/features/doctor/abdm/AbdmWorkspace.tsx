"use client";

import { useEffect, useRef, useState } from "react";
import { searchPatients } from "@/features/receptionist/api";
import type { PatientSearchResult } from "@/features/receptionist/types";
import { formatDateTime, getUserFacingError, newIdempotencyKey } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import {
  askConsent, askRecords, HI_TYPES, loadWorkspace, PURPOSES,
  type Artefact, type ConsentRequest, type HiType, type Purpose, type Workspace,
} from "./api";
import { PageHeading } from "@/components/common/PageHeading";
import { localToday } from "@/lib/dates";
import { sexLabel } from "@/lib/sex-label";
import { ExternalRecordViewer } from "./ExternalRecordViewer";
import { DocumentSharing } from "./DocumentSharing";
import { DELIVERY_LABELS, formatHiType, RECORD_LABELS, statusText, TRANSFER_LABELS } from "./labels";

const inputClass = "w-full rounded-md border border-border bg-background px-3 py-2";
const buttonClass = "rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50";
const quietButtonClass = "rounded-md border border-border bg-card px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50";

const PURPOSE_LABELS: Record<string, MessageKey> = {
  CAREMGT: "doctor.abdm.purposeCareManagement",
  PATRQT: "doctor.abdm.purposeSelfRequested",
  BTG: "doctor.abdm.purposeBreakTheGlass",
};

const STATUS_LABELS: Record<string, MessageKey> = {
  requested: "doctor.abdm.statusRequested",
  granted: "doctor.abdm.statusGranted",
  denied: "doctor.abdm.statusDenied",
  revoked: "doctor.abdm.statusRevoked",
  expired: "doctor.abdm.statusExpired",
  failed: "doctor.abdm.statusFailed",
};

function formatAbhaNumber(value: string): string {
  return value.replace(/^(\d{2})(\d{4})(\d{4})(\d{4})$/, "$1-$2-$3-$4");
}

/** Every detail NHA's HIU_FLOW_102 and HIU_FLOW_104 look for on one request. */
function ConsentDetails({ request, patientName, abhaNumber }: {
  request: ConsentRequest; patientName: string; abhaNumber: string | null;
}) {
  const { t } = useLocale();
  const purpose = PURPOSE_LABELS[request.purpose_code];
  // Several hospitals may answer one request; the patient sets one permission
  // for all of them, so the first fetched grant describes it.
  const granted: Artefact | undefined = request.artefacts.find((artefact) => artefact.expires_at);
  const hiTypes = granted?.hi_types ?? request.hi_types;
  const from = granted?.date_range_from ?? request.date_range_from;
  const to = granted?.date_range_to ?? request.date_range_to;
  const expiry = granted?.expires_at ?? request.requested_expiry;
  const changed =
    hiTypes.length !== request.hi_types.length ||
    hiTypes.some((type) => !request.hi_types.includes(type)) ||
    ([[from, request.date_range_from], [to, request.date_range_to], [expiry, request.requested_expiry]] as const)
      .some(([now, asked]) => new Date(now).getTime() !== new Date(asked).getTime());
  const rows: [MessageKey, string][] = [
    ["doctor.abdm.fieldPatient", patientName],
    ["doctor.abdm.fieldAbhaNumber", abhaNumber ? formatAbhaNumber(abhaNumber) : t("doctor.abdm.notRecorded")],
    ["doctor.abdm.fieldAbhaAddress", request.abha_address],
    ["doctor.abdm.fieldPurpose", purpose ? t(purpose) : request.purpose_code],
    ["doctor.abdm.fieldRecordTypes", hiTypes.map(formatHiType).join(", ")],
    ["doctor.abdm.recordsFrom", formatDateTime(from)],
    ["doctor.abdm.recordsTo", formatDateTime(to)],
    ["doctor.abdm.fieldRequestedOn", formatDateTime(request.requested_at)],
    ...(request.granted_at && request.status !== "granted"
      ? [["doctor.abdm.fieldGrantedOn", formatDateTime(request.granted_at)] as [MessageKey, string]]
      : []),
    ["doctor.abdm.consentExpires", formatDateTime(expiry)],
  ];
  return (
    <div className="space-y-2">
      <h3 className="font-medium">
        {statusText(t, STATUS_LABELS, request.status)}
        {" · "}
        {request.status_at ? formatDateTime(request.status_at) : t("doctor.abdm.timeNotRecorded")}
      </h3>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">{t(label)}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
      {changed && <p className="text-sm">{t("doctor.abdm.patientChangedConsent")}</p>}
    </div>
  );
}

export function AbdmWorkspace() {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const [dob, setDob] = useState("");
  const [matches, setMatches] = useState<PatientSearchResult[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [selected, setSelected] = useState<PatientSearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function search() {
    const missing = query.trim().length < 2 || !dob;
    if (missing || dob > localToday()) {
      setMatches([]);
      setHasSearched(false);
      setError(t(missing ? "doctor.abdm.errSearchIncomplete" : "doctor.abdm.errDobInFuture"));
      return;
    }
    setBusy(true);
    setError(null);
    setHasSearched(false);
    setMatches([]);
    setSelected(null);
    try {
      const results = (await searchPatients({ full_name: query.trim(), dob })).items;
      setMatches(results);
      setHasSearched(true);
    } catch (reason) {
      setError(getUserFacingError(reason, t("doctor.abdm.errSearchFailed")));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-6 p-5">
      <PageHeading titleKey="doctor.abdmTitle" subtitleKey="doctor.abdmSubtitle" />
      <form
        className="surface-card space-y-3 p-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <label className="block space-y-1">
            <span className="text-sm font-medium">{t("doctor.abdm.findPatientByName")}</span>
            <input
              className={inputClass}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setHasSearched(false);
              }}
              maxLength={120}
              autoComplete="off"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium">{t("doctor.abdm.dateOfBirth")}</span>
            <input
              type="date"
              className={inputClass}
              value={dob}
              onChange={(event) => {
                setDob(event.target.value);
                setHasSearched(false);
              }}
              max={localToday()}
            />
          </label>
        </div>
        <button className={buttonClass} disabled={busy}>
          {busy ? t("common.searching") : t("doctor.abdm.searchPatients")}
        </button>
        {error && <p role="alert" className="text-danger">{error}</p>}
        {hasSearched && !busy && !error && matches.length === 0 && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("doctor.abdm.noPatientFound")}
          </p>
        )}
        {matches.length > 0 && <ul className="divide-y divide-border overflow-hidden rounded-md border border-border">
          {matches.map((patient) => (
            <li key={patient.id}>
              <button
                type="button"
                aria-pressed={selected?.id === patient.id}
                className={`block w-full px-4 py-3 text-left hover:bg-muted ${selected?.id === patient.id ? "bg-primary/5" : ""}`}
                onClick={() => setSelected(patient)}
              >
                <span className="block font-medium text-primary">{patient.full_name}</span>
                <span className="block text-sm text-muted-foreground">
                  {[
                    patient.uhid ?? t("doctor.abdm.noUhid"),
                    sexLabel(t, patient.sex),
                    patient.age_years != null
                      ? t("receptionist.abha.ageYears", { years: patient.age_years })
                      : t("doctor.abdm.unknownAge"),
                  ].join(" · ")}
                </span>
              </button>
            </li>
          ))}
        </ul>}
        {matches.length === 20 && (
          <p className="text-sm text-muted-foreground">{t("doctor.abdm.refineSearch")}</p>
        )}
      </form>
      {selected && <PatientWorkspace key={selected.id} patientId={selected.id} />}
    </div>
  );
}

function PatientWorkspace({ patientId }: { patientId: string }) {
  const { t } = useLocale();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** What is wrong with the request form, said next to its button. */
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [expiry, setExpiry] = useState("");
  const [types, setTypes] = useState<HiType[]>([]);
  const [purpose, setPurpose] = useState<Purpose>("CAREMGT");
  const [viewId, setViewId] = useState<string | null>(null);
  const retry = useRef<{ signature: string; key: string } | null>(null);
  const transferKeys = useRef(new Map<string, string>());
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    let controller: AbortController | null = null;
    let disposed = false;
    async function load() {
      controller?.abort();
      controller = new AbortController();
      const attempt = controller;
      if (document.hidden) {
        setViewId(null);
        return;
      }
      try {
        const result = await loadWorkspace(patientId, offset, attempt.signal);
        if (!disposed && !attempt.signal.aborted) {
          setWorkspace(result);
          setError(null);
        }
      } catch (reason) {
        if (!disposed && !attempt.signal.aborted) {
          setWorkspace(null);
          setViewId(null);
          setError(getUserFacingError(reason, t("doctor.abdm.errLoadWorkspace")));
        }
      }
    }
    void load();
    const onVisibility = () => {
      void load();
    };
    const timer = window.setInterval(onVisibility, 10000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [patientId, offset, refresh, t]);
  async function requestConsent() {
    const start = new Date(from);
    const end = new Date(to);
    const until = new Date(expiry);
    if (!workspace?.identity_verified || !workspace.abha_address) {
      setFormError(t("doctor.abdm.errVerifyBeforeConsent"));
      return;
    }
    if (!workspace.requester_ready) {
      setFormError(t("doctor.abdm.errRequesterNotReady"));
      return;
    }
    if (
      !types.length ||
      [start, end, until].some((date) => !Number.isFinite(date.getTime())) ||
      start > end ||
      until.getTime() <= Date.now()
    ) {
      setFormError(t("doctor.abdm.errConsentFields"));
      return;
    }
    const body = {
      patient_id: patientId,
      abha_address: workspace.abha_address,
      purpose_code: purpose,
      hi_types: types,
      date_range_from: start.toISOString(),
      date_range_to: end.toISOString(),
      requested_expiry: until.toISOString(),
    };
    const signature = JSON.stringify(body);
    if (retry.current?.signature !== signature) retry.current = { signature, key: newIdempotencyKey() };
    setBusy(true);
    setError(null);
    setFormError(null);
    setNotice(null);
    try {
      await askConsent(body, retry.current.key);
      if (active.current) {
        setNotice(t("doctor.abdm.noticeConsentQueued"));
        setRefresh((value) => value + 1);
      }
    } catch (reason) {
      if (active.current) setFormError(getUserFacingError(reason, t("doctor.abdm.errConsentQueue")));
    } finally {
      if (active.current) setBusy(false);
    }
  }
  async function requestData(artefactId: string) {
    const key = transferKeys.current.get(artefactId) ?? newIdempotencyKey();
    transferKeys.current.set(artefactId, key);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await askRecords(artefactId, key);
      if (active.current) {
        setNotice(t("doctor.abdm.noticeDataQueued"));
        setRefresh((value) => value + 1);
      }
    } catch (reason) {
      if (active.current) setError(getUserFacingError(reason, t("doctor.abdm.errDataQueue")));
    } finally {
      if (active.current) setBusy(false);
    }
  }
  const availableRecords =
    workspace?.requests.flatMap((request) =>
      request.transfers.flatMap((transfer) => transfer.records),
    ) ?? [];
  const dateFields: [string, string, (value: string) => void][] = [
    [t("doctor.abdm.recordsFrom"), from, setFrom],
    [t("doctor.abdm.recordsTo"), to, setTo],
    [t("doctor.abdm.consentExpires"), expiry, setExpiry],
  ];
  return (
    <div className="space-y-5">
      {error && <p role="alert" className="text-danger">{error}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {!workspace && !error && <p role="status">{t("doctor.abdm.loadingWorkspace")}</p>}
      {workspace && (
        <>
          <DocumentSharing patientId={patientId} verified={workspace.identity_verified} />
          <section className="surface-card space-y-3 p-5">
            <h2 className="text-xl font-semibold">{workspace.patient_name}</h2>
            <p>
              {workspace.identity_verified
                ? t("doctor.abdm.verifiedAbha", { address: workspace.abha_address ?? "" })
                : t("doctor.abdm.verifyAtReception")}
            </p>
            <p className="text-sm text-muted-foreground">{t("doctor.abdm.scopeNotice")}</p>
            {!workspace.requester_ready && (
              <p role="alert" className="text-danger">
                {t("doctor.abdm.requesterIncomplete")}
              </p>
            )}
            {workspace.requester_ready && workspace.sandbox_test_requester && (
              <p role="note" className="text-sm font-medium text-warning">
                {t("doctor.abdm.sandboxTestRequester")}
              </p>
            )}
            <form
              className="space-y-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void requestConsent();
              }}
            >
              <fieldset
                disabled={busy || !workspace.identity_verified || !workspace.requester_ready}
                className="space-y-4"
              >
                <legend className="font-medium">{t("doctor.abdm.requestConsent")}</legend>
                <label className="block max-w-sm space-y-1">
                  <span className="text-sm">{t("doctor.abdm.fieldPurpose")}</span>
                  <select
                    className={inputClass}
                    value={purpose}
                    onChange={(event) => setPurpose(event.target.value as Purpose)}
                  >
                    {PURPOSES.map((code) => (
                      <option key={code} value={code}>{t(PURPOSE_LABELS[code])}</option>
                    ))}
                  </select>
                </label>
                <div className="grid gap-3 md:grid-cols-3">
                  {dateFields.map(([label, value, setter]) => (
                    <label key={label} className="space-y-1">
                      <span className="text-sm">{label}</span>
                      <input
                        type="datetime-local"
                        className={inputClass}
                        value={value}
                        onChange={(event) => setter(event.target.value)}
                      />
                    </label>
                  ))}
                </div>
                <fieldset>
                  <legend className="mb-2 text-sm">{t("doctor.abdm.requiredRecordTypes")}</legend>
                  <div className="flex flex-wrap gap-4">
                    {HI_TYPES.map((type) => (
                      <label className="flex items-center gap-2 text-sm" key={type}>
                        <input
                          type="checkbox"
                          checked={types.includes(type)}
                          onChange={(event) =>
                            setTypes((current) =>
                              event.target.checked
                                ? [...current, type]
                                : current.filter((entry) => entry !== type),
                            )
                          }
                        />
                        {formatHiType(type)}
                      </label>
                    ))}
                  </div>
                </fieldset>
                {formError && <p role="alert" className="text-sm text-danger">{formError}</p>}
                <button className={buttonClass} disabled={busy}>
                  {t("doctor.abdm.queueConsentRequest")}
                </button>
              </fieldset>
            </form>
          </section>
          <section className="surface-card space-y-4 p-5" aria-label={t("doctor.ui.consentAndTransferStatus")}>
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-xl font-semibold">{t("doctor.abdm.consentAndDelivery")}</h2>
              <button
                type="button"
                className={quietButtonClass}
                onClick={() => {
                  setViewId(null);
                  setRefresh((value) => value + 1);
                }}
              >
                {t("doctor.abdm.refreshStatus")}
              </button>
            </div>
            {!workspace.requests.length && (
              <p className="text-sm text-muted-foreground">{t(offset > 0 ? "doctor.abdm.noConsentRequests" : "doctor.abdm.noConsentRequestsYet")}</p>
            )}
            {workspace.requests.map((request) => (
              <article key={request.id} className="space-y-3 rounded border border-border p-4">
                <ConsentDetails
                  request={request}
                  patientName={workspace.patient_name}
                  abhaNumber={workspace.abha_number}
                />
                <p className="text-sm">
                  {t("doctor.abdm.deliveryLabel", {
                    delivery: request.delivery_status
                      ? statusText(t, DELIVERY_LABELS, request.delivery_status)
                      : t("doctor.abdm.deliveryNotQueued"),
                  })}
                </p>
                {request.delivery_status === "dead" && (
                  <p role="alert" className="text-danger">
                    {t("doctor.abdm.deliveryDead")}
                  </p>
                )}
                {request.artefacts.map((artefact) => (
                  <div key={artefact.id} className="flex flex-wrap items-center gap-3">
                    <span>
                      {t("doctor.abdm.grantStatus", {
                        source: artefact.source_name ?? t("doctor.abdm.sourceNotYetKnown"),
                        status: statusText(t, STATUS_LABELS, artefact.status),
                        expiry: artefact.expires_at
                          ? formatDateTime(artefact.expires_at)
                          : t("doctor.abdm.expiryUnknown"),
                      })}
                    </span>
                    <button
                      type="button"
                      className={buttonClass}
                      disabled={busy || artefact.status !== "granted" || !artefact.expires_at}
                      onClick={() => void requestData(artefact.id)}
                    >
                      {t("doctor.abdm.requestConsentedRecords")}
                    </button>
                  </div>
                ))}
                {request.transfers.map((transfer) => (
                  <div key={transfer.id} className="space-y-2 border-t pt-2">
                    <p className="text-sm">
                      {t("doctor.abdm.transferStatus", {
                        status: statusText(t, TRANSFER_LABELS, transfer.status),
                        delivery: transfer.delivery_status
                          ? statusText(t, DELIVERY_LABELS, transfer.delivery_status)
                          : t("doctor.abdm.deliveryNotQueued"),
                        received: transfer.received_pages,
                        expected: transfer.expected_pages ?? t("doctor.abdm.expiryUnknown"),
                      })}
                    </p>
                    {transfer.records.map((record) => (
                      <div key={record.id} className="flex flex-wrap items-center gap-3">
                        <span>
                          {record.hi_type ? formatHiType(record.hi_type) : t("doctor.abdm.rejectedRecord")} ·{" "}
                          {record.source_hip_id ?? t("doctor.abdm.unverifiedSource")} ·{" "}
                          {record.document_at
                            ? formatDateTime(record.document_at)
                            : t("doctor.abdm.unknownDate")}{" "}
                          · {statusText(t, RECORD_LABELS, record.status)}
                        </span>
                        <button
                          type="button"
                          disabled={!record.available}
                          className={quietButtonClass}
                          onClick={() => setViewId(record.id)}
                        >
                          {t("doctor.abdm.viewRecord")}
                        </button>
                      </div>
                    ))}
                  </div>
                ))}
              </article>
            ))}
            {(offset > 0 || workspace.next_offset !== null) && <div className="flex gap-3">
              <button
                type="button"
                className={quietButtonClass}
                disabled={offset === 0}
                onClick={() => {
                  setViewId(null);
                  setOffset(Math.max(0, offset - 20));
                }}
              >
                {t("common.previous")}
              </button>
              <button
                type="button"
                className={quietButtonClass}
                disabled={workspace.next_offset === null}
                onClick={() => {
                  setViewId(null);
                  setOffset(workspace.next_offset ?? offset);
                }}
              >
                {t("common.next")}
              </button>
            </div>}
          </section>
        </>
      )}
      {viewId && availableRecords.some((record) => record.id === viewId && record.available) && (
        <ExternalRecordViewer key={viewId} id={viewId} close={() => setViewId(null)} />
      )}
    </div>
  );
}
