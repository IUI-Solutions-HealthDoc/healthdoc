"use client";

import { useState, type FormEvent } from "react";

import { AppointmentPatientPicker } from "@/features/appointments/components/AppointmentPatientPicker";
import type { PatientSearchResult } from "@/features/receptionist/types";
import { getUserFacingError, newIdempotencyKey } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import { raiseGrievance } from "./api";
import { GRIEVANCE_TYPE_KEYS } from "./labels";
import type { Grievance, GrievanceType } from "./types";

/** The longest a hospital may take to answer: DPDP Rules 2025, rule 14(3). */
const RESPONSE_DAYS = 90;

function dayFromNow(days: number): string {
  const day = new Date();
  day.setDate(day.getDate() + days);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

/** Records a complaint that reached the hospital in person, by phone or by letter. */
export function GrievanceForm({ onSaved, onCancel }: {
  onSaved: (grievance: Grievance) => void;
  onCancel: () => void;
}) {
  const { t } = useLocale();
  const [patient, setPatient] = useState<PatientSearchResult | null>(null);
  const [type, setType] = useState<GrievanceType | "">("");
  const [description, setDescription] = useState("");
  const [due, setDue] = useState(() => dayFromNow(RESPONSE_DAYS));
  const [key, setKey] = useState(newIdempotencyKey);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const range = { min: dayFromNow(1), max: dayFromNow(RESPONSE_DAYS) };
  const dueOk = due >= range.min && due <= range.max;

  // The key belongs to one set of details: a correction is a new request.
  const changed = () => setKey(newIdempotencyKey());

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (busy || !patient || !type || !description.trim() || !dueOk) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await raiseGrievance({
        patient_id: patient.id,
        grievance_type: type,
        description: description.trim(),
        due_at: new Date(`${due}T18:00:00`).toISOString(),
        assigned_to: null,
      }, key));
    } catch (reason) {
      setError(getUserFacingError(reason, t("dpdp.grievanceRecordFailed")));
    } finally {
      setBusy(false);
    }
  }

  const field = "mt-1 w-full rounded-md border border-border bg-background p-2 aria-[invalid=true]:border-danger";
  return (
    <form onSubmit={submit} noValidate className="space-y-4 rounded border border-border p-4 text-sm">
      <h3 className="text-base font-semibold">{t("dpdp.grievanceRecord")}</h3>
      <AppointmentPatientPicker
        id="grievance-patient"
        patient={patient}
        onChange={(found) => { setPatient(found); changed(); }}
        missing={tried && !patient}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-muted-foreground">{t("dpdp.grievanceType")} *</span>
          <select
            className={field}
            value={type}
            aria-invalid={tried && !type}
            onChange={(event) => { setType(event.target.value as GrievanceType | ""); changed(); }}
          >
            <option value="">{t("dpdp.grievanceTypeChoose")}</option>
            {(Object.keys(GRIEVANCE_TYPE_KEYS) as GrievanceType[]).map((value) => (
              <option key={value} value={value}>{t(GRIEVANCE_TYPE_KEYS[value])}</option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="text-muted-foreground">{t("dpdp.grievanceAnswerBy")} *</span>
          <input
            type="date"
            className={field}
            value={due}
            min={range.min}
            max={range.max}
            aria-invalid={!dueOk}
            onChange={(event) => { setDue(event.target.value); changed(); }}
          />
          <span className={`text-xs ${dueOk ? "text-muted-foreground" : "text-danger"}`}>
            {t("dpdp.grievanceAnswerByHint", { days: RESPONSE_DAYS })}
          </span>
        </label>
      </div>
      <label className="block">
        <span className="text-muted-foreground">{t("dpdp.grievanceDescription")} *</span>
        <textarea
          className={`${field} min-h-24`}
          maxLength={10000}
          value={description}
          aria-invalid={tried && !description.trim()}
          onChange={(event) => { setDescription(event.target.value); changed(); }}
        />
      </label>
      {tried && (!type || !description.trim()) ? (
        <p role="alert" className="text-xs text-danger">{t("dpdp.grievanceMissing")}</p>
      ) : null}
      {error ? <p role="alert" className="rounded-md bg-danger-muted p-3 text-danger">{error}</p> : null}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
        >
          {busy ? t("common.saving") : t("dpdp.grievanceSave")}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="rounded-md border border-border px-4 py-2">
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}
