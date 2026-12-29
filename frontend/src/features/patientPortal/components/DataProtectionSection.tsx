"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { GRIEVANCE_STATUS_KEYS, GRIEVANCE_TYPE_KEYS } from "@/features/dpdp/labels";
import type { GrievanceType } from "@/features/dpdp/types";
import { formatDateTime, getUserFacingError, newIdempotencyKey } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

import { getPortalDataProtection, raisePortalConcern, type PortalDataProtection } from "../api";

/** Whom to write to about one's data, and a way to complain that reaches the hospital's register. */
export function DataProtectionSection() {
  const { t } = useLocale();
  const [data, setData] = useState<PortalDataProtection | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<GrievanceType | "">("");
  const [description, setDescription] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await getPortalDataProtection());
      setLoadError(null);
    } catch (reason) {
      setLoadError(getUserFacingError(reason, t("patientPortal.concern.errLoad")));
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !type || !description.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await raisePortalConcern({ concern_type: type, description: description.trim() }, key);
      setOpen(false);
      setType("");
      setDescription("");
      setKey(newIdempotencyKey());
      setNotice(t("patientPortal.concern.sent", { number: saved.number, date: formatDate(saved.answer_by) }));
      await load();
    } catch (reason) {
      setError(getUserFacingError(reason, t("patientPortal.concern.errSend")));
    } finally {
      setBusy(false);
    }
  }

  const field = "mt-1 w-full rounded-md border border-border bg-background p-2";
  return (
    <section className="surface-card overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-5">
        <div>
          <h2 className="text-lg font-semibold">{t("patientPortal.concern.title")}</h2>
          {data ? (
            <p className="mt-1 text-sm text-muted-foreground">
              {data.officer_contact
                ? t("patientPortal.concern.officer", { name: data.officer_name ?? "—", contact: data.officer_contact })
                : t("patientPortal.concern.noOfficer")}
            </p>
          ) : null}
        </div>
        {data && !open ? (
          <button
            type="button"
            onClick={() => { setNotice(null); setOpen(true); }}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            {t("patientPortal.concern.raise")}
          </button>
        ) : null}
      </div>

      <div className="space-y-4 p-5 text-sm">
        {loadError ? <p role="alert" className="text-danger">{loadError}</p> : null}
        {notice ? <p role="status" className="rounded-md bg-success-muted p-3 text-success">{notice}</p> : null}

        {open && data ? (
          <form onSubmit={submit} className="space-y-3 rounded-md border border-border p-4">
            <p className="text-muted-foreground">{t("patientPortal.concern.hint", { days: data.response_days })}</p>
            <label className="block">
              <span className="text-muted-foreground">{t("dpdp.grievanceType")} *</span>
              <select
                className={field}
                value={type}
                onChange={(event) => { setType(event.target.value as GrievanceType | ""); setKey(newIdempotencyKey()); }}
              >
                <option value="">{t("dpdp.grievanceTypeChoose")}</option>
                {(Object.keys(GRIEVANCE_TYPE_KEYS) as GrievanceType[]).map((value) => (
                  <option key={value} value={value}>{t(GRIEVANCE_TYPE_KEYS[value])}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-muted-foreground">{t("dpdp.grievanceDescription")} *</span>
              <textarea
                className={`${field} min-h-24`}
                maxLength={2000}
                value={description}
                onChange={(event) => { setDescription(event.target.value); setKey(newIdempotencyKey()); }}
              />
            </label>
            {error ? <p role="alert" className="rounded-md bg-danger-muted p-3 text-danger">{error}</p> : null}
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={busy || !type || !description.trim()}
                className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
              >
                {busy ? t("patientPortal.concern.sending") : t("patientPortal.concern.send")}
              </button>
              <button type="button" disabled={busy} onClick={() => setOpen(false)} className="rounded-md border border-border px-4 py-2">
                {t("common.cancel")}
              </button>
            </div>
          </form>
        ) : null}

        {data && data.concerns.length === 0 && !open ? (
          <p className="text-muted-foreground">{t("patientPortal.concern.none")}</p>
        ) : null}
        {data && data.concerns.length > 0 ? (
          <ul className="space-y-2">
            {data.concerns.map((concern) => (
              <li key={concern.id} className="rounded-md border border-border p-3">
                <p className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {concern.number} · {t(GRIEVANCE_TYPE_KEYS[concern.concern_type])}
                  </span>
                  <span className="rounded bg-muted px-2 py-0.5 text-xs">{t(GRIEVANCE_STATUS_KEYS[concern.status])}</span>
                </p>
                <p className="mt-1 whitespace-pre-wrap">{concern.description}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("patientPortal.concern.dates", { sent: formatDateTime(concern.created_at), due: formatDate(concern.answer_by) })}
                </p>
                {concern.resolution ? (
                  <p className="mt-1">{t("patientPortal.concern.answer", { text: concern.resolution })}</p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
