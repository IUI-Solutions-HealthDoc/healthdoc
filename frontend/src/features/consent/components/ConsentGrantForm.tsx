"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { FACILITY_TIME_ZONE, localToday } from "@/lib/dates";
import { useLocale, translate } from "@/lib/i18n";
import { useRetryKey } from "@/lib/useRetryKey";
import { useAuth } from "@/providers/auth-provider";
import { createConsentRecord, listConsentPurposes } from "../api";
import { consentChannelFormLabel, consentPurposeLabel, isTreatmentConsent } from "../i18nLabels";
import type {
  ConsentChannel,
  ConsentPurpose,
  ConsentRecord,
  GrantedByType,
} from "../types";

type Props = {
  patientId: string;
  existingRecords?: ConsentRecord[];
  onCreated: (record: ConsentRecord) => void;
};

const GRANT_FORM_CHANNELS: ConsentChannel[] = ["written", "verbal", "digital_otp"];

const GRANTERS: Array<{ value: GrantedByType; label: string }> = [
  { value: "patient", get label() { return translate("common.patient"); } },
  { value: "guardian", get label() { return translate("receptionist.ui.guardian"); } },
  { value: "nominee", get label() { return translate("consent.msg.nominee"); } },
];

function defaultExpiry(days: number | null): string {
  if (days === null) return "";
  return localToday(new Date(Date.now() + days * 86_400_000));
}

/** The last second of that day at the hospital, whatever zone this computer is set to. */
function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59${FACILITY_TIME_ZONE === "Asia/Kolkata" ? "+05:30" : ""}`).toISOString();
}

export function ConsentGrantForm({ patientId, existingRecords = [], onCreated }: Props) {
  const { t } = useLocale();
  // A doctor explains an operation and records the consent; the server refuses the others.
  const mayRecordTreatment = useAuth().user?.roles?.includes("doctor") ?? false;
  const [purposes, setPurposes] = useState<ConsentPurpose[] | null>(null);
  const [purposeId, setPurposeId] = useState("");
  const [channel, setChannel] = useState<ConsentChannel>("written");
  const [grantedBy, setGrantedBy] = useState<GrantedByType>("patient");
  const [representativeName, setRepresentativeName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [treatment, setTreatment] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ConsentRecord | null>(null);
  const retryKey = useRetryKey();
  // A minor's consent is a guardian's decision. "Patient" was offered and
  // saved for a 4-year-old (QA 16 Oct 2026); the server now refuses it, and
  // the form starts on Guardian with the guardian from registration.
  const [minorAge, setMinorAge] = useState<number | null>(null);

  const [mountedAt] = useState(() => Date.now());

  const activeGrantedPurposeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rec of existingRecords) {
      if (rec.status !== "granted") continue;
      if (rec.expires_at && Date.parse(rec.expires_at) <= mountedAt) continue;
      // A patient can agree to a second operation; the server refuses the same one twice.
      if (isTreatmentConsent(rec.purpose_code)) continue;
      ids.add(rec.purpose_id);
    }
    return ids;
  }, [existingRecords, mountedAt]);

  const activeGrantedRef = useRef(activeGrantedPurposeIds);
  activeGrantedRef.current = activeGrantedPurposeIds;

  const selectedAlreadyActive = Boolean(purposeId && activeGrantedPurposeIds.has(purposeId));

  useEffect(() => {
    let cancelled = false;
    api<{ age_years?: number | null; guardian_name?: string | null; guardian_relationship?: string | null }>(
      `/patients/${patientId}`,
    )
      .then((p) => {
        if (cancelled || p.age_years === null || p.age_years === undefined || p.age_years >= 18) return;
        setMinorAge(p.age_years);
        setGrantedBy("guardian");
        if (p.guardian_name) setRepresentativeName(p.guardian_name);
        if (p.guardian_relationship) setRelationship(p.guardian_relationship);
      })
      .catch(() => {
        // The server still refuses a minor's own consent; the form only loses the head start.
      });
    return () => {
      cancelled = true;
    };
  }, [patientId]);

  useEffect(() => {
    let cancelled = false;
    listConsentPurposes()
      .then((rows) => {
        if (cancelled) return;
        const active = rows.filter(
          (row) => row.is_active && (mayRecordTreatment || !isTreatmentConsent(row.purpose_code)),
        );
        setPurposes(active);
        const alreadyActive = activeGrantedRef.current;
        const preferred =
          active.find((row) => row.purpose_code === "clinical_review" && !alreadyActive.has(row.id)) ??
          active.find((row) => !alreadyActive.has(row.id)) ??
          active.find((row) => row.purpose_code === "clinical_review") ??
          active[0];
        if (preferred) {
          setPurposeId(preferred.id);
          setExpiresOn(defaultExpiry(preferred.default_expiry_days));
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setPurposes([]);
          setError(reason instanceof ApiError ? reason.message : translate("consent.msg.couldNotLoadConsentPurposes"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mayRecordTreatment]);

  const needsTreatment = isTreatmentConsent(purposes?.find((row) => row.id === purposeId)?.purpose_code);
  const needsRepresentative = grantedBy !== "patient";
  const canSubmit = useMemo(
    () =>
      Boolean(purposeId) &&
      !selectedAlreadyActive &&
      (!needsRepresentative || Boolean(representativeName.trim() && relationship.trim())) &&
      (!needsTreatment || Boolean(treatment.trim())) &&
      !busy,
    [busy, needsRepresentative, needsTreatment, purposeId, relationship, representativeName, selectedAlreadyActive, treatment],
  );

  function changePurpose(nextId: string) {
    setPurposeId(nextId);
    const purpose = purposes?.find((row) => row.id === nextId);
    setExpiresOn(defaultExpiry(purpose?.default_expiry_days ?? null));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit) {
      setError(translate("consent.msg.completeTheRequiredConsentFieldsBefore"));
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const decision = {
        purpose_id: purposeId,
        granted_by_type: grantedBy,
        guardian_name: needsRepresentative ? representativeName.trim() : null,
        guardian_relationship: needsRepresentative ? relationship.trim() : null,
        expires_at: expiresOn ? endOfDay(expiresOn) : null,
        channel,
        ...(needsTreatment ? { scope: [treatment.trim()] } : {}),
        status: "granted" as const,
      };
      const record = await createConsentRecord(patientId, decision, retryKey.keyFor(decision));
      retryKey.saved();
      setTreatment("");
      setCreated(record);
      onCreated(record);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("consent.msg.couldNotRecordConsent"));
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <section className="surface-card space-y-2 border border-success/30 bg-success-muted p-5">
        <h2 className="text-base font-semibold text-success">{t("consent.ui.consentRecorded")}</h2>
        <p className="text-sm text-muted-foreground">{t("consent.ui.theDecisionIsNowInThe")}</p>
        <button
          type="button"
          className="text-sm font-medium underline"
          onClick={() => {
            setCreated(null);
            setError(null);
          }}
        >{t("consent.ui.recordAnotherConsent")}</button>
      </section>
    );
  }

  return (
    <form onSubmit={submit} className="surface-card space-y-4 p-5">
      <div>
        <h2 className="text-base font-semibold">{t("consent.recordConsent")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("consent.ui.recordTheDecisionCommunicatedByThe")}</p>
      </div>

      {purposes === null ? (
        <p className="text-sm text-muted-foreground">{t("consent.loadingPurposes")}</p>
      ) : purposes.length === 0 ? (
        <p role="alert" className="text-sm text-danger">{t("consent.ui.noActiveConsentPurposeIsConfigured")}</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.purpose")} *</span>
            <select
              required
              name="purpose_id"
              value={purposeId}
              onChange={(event) => changePurpose(event.target.value)}
              className="w-full rounded-md border border-border bg-background px-3 py-2"
            >
              {purposes.map((purpose) => {
                const alreadyActive = activeGrantedPurposeIds.has(purpose.id);
                return (
                  <option key={purpose.id} value={purpose.id}>
                    {consentPurposeLabel(t, purpose.purpose_code)}
                    {alreadyActive ? ` (${t("consent.ui.alreadyActiveBadge")})` : ""}
                  </option>
                );
              })}
            </select>
            {selectedAlreadyActive ? (
              <p role="status" className="text-xs font-medium text-amber-700">
                {t("consent.ui.purposeAlreadyActiveHint")}
              </p>
            ) : null}
          </label>

          {needsTreatment ? (
            <label className="space-y-1 text-sm md:col-span-2">
              <span className="text-muted-foreground">{t("consent.ui.treatment")} *</span>
              <input
                required
                maxLength={200}
                name="treatment"
                autoComplete="off"
                placeholder={t("consent.ui.treatmentExample")}
                value={treatment}
                onChange={(event) => setTreatment(event.target.value)}
                className="w-full rounded-md border border-border px-3 py-2"
              />
            </label>
          ) : null}

          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.channel")} *</span>
            <select
              required
              name="channel"
              value={channel}
              onChange={(event) => setChannel(event.target.value as ConsentChannel)}
              className="w-full rounded-md border border-border bg-background px-3 py-2"
            >
              {GRANT_FORM_CHANNELS.map((value) => (
                <option key={value} value={value}>
                  {consentChannelFormLabel(t, value)}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("consent.ui.decisionGivenBy")}</span>
            <select
              required
              name="granted_by_type"
              value={grantedBy}
              onChange={(event) => setGrantedBy(event.target.value as GrantedByType)}
              className="w-full rounded-md border border-border bg-background px-3 py-2"
            >
              {GRANTERS.map((option) => (
                <option key={option.value} value={option.value} disabled={option.value === "patient" && minorAge !== null}>
                  {option.label}
                </option>
              ))}
            </select>
            {minorAge !== null && (
              <span className="block text-xs text-muted-foreground">
                {t("consent.minorNeedsGuardian", { age: minorAge })}
              </span>
            )}
          </label>

          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.validUntil")}</span>
            <input
              type="date"
              name="expires_on"
              min={localToday()}
              value={expiresOn}
              onChange={(event) => setExpiresOn(event.target.value)}
              className="w-full rounded-md border border-border px-3 py-2"
            />
            <span className="block text-xs text-muted-foreground">{t("consent.ui.leaveBlankOnlyWhenThePurpose")}</span>
          </label>

          {needsRepresentative ? (
            <>
              <label className="space-y-1 text-sm">
                <span className="text-muted-foreground">{t("consent.ui.representativeName")}</span>
                <input
                  required
                  minLength={2}
                  maxLength={120}
                  name="representative_name"
                  autoComplete="off"
                  value={representativeName}
                  onChange={(event) => setRepresentativeName(event.target.value)}
                  className="w-full rounded-md border border-border px-3 py-2"
                />
              </label>
              <label className="space-y-1 text-sm">
                <span className="text-muted-foreground">{t("consent.ui.relationship")}</span>
                <input
                  required
                  minLength={2}
                  maxLength={80}
                  name="representative_relationship"
                  autoComplete="off"
                  value={relationship}
                  onChange={(event) => setRelationship(event.target.value)}
                  className="w-full rounded-md border border-border px-3 py-2"
                />
              </label>
            </>
          ) : null}
        </div>
      )}

      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}

      <button
        type="submit"
        disabled={!canSubmit || purposes?.length === 0}
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {busy ? t("consent.recording") : t("consent.recordConsent")}
      </button>
    </form>
  );
}
