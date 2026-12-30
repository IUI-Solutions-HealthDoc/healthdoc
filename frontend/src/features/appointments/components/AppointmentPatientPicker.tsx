"use client";

import { useState, type SyntheticEvent } from "react";

import { searchPatients } from "@/features/receptionist/api";
import type { PatientSearchResult } from "@/features/receptionist/types";
import { getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { classifyPatientQuery } from "../deskLogic";
import { FIELD_ERROR, LABEL } from "./dialogStyles";

/** Finds the patient by UHID or mobile number inside the booking dialog. */
export function AppointmentPatientPicker({ id, patient, onChange, missing }: {
  id: string;
  patient: PatientSearchResult | null;
  onChange: (patient: PatientSearchResult | null) => void;
  /** The form was sent without a patient. */
  missing: boolean;
}) {
  const { t } = useLocale();
  const [term, setTerm] = useState("");
  const [results, setResults] = useState<PatientSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [message, setMessage] = useState<{ tone: "error" | "info"; text: string } | null>(null);

  async function search(event: SyntheticEvent) {
    event.preventDefault();
    const query = classifyPatientQuery(term);
    setResults([]);
    if (query.kind === "invalid") {
      setMessage({ tone: "error", text: t("receptionist.errPatientQueryFormat") });
      return;
    }
    setMessage(null);
    setSearching(true);
    try {
      const items = (await searchPatients(query.criteria)).items ?? [];
      setResults(items);
      if (items.length === 0) setMessage({ tone: "info", text: t("receptionist.noPatientMatch") });
    } catch (reason) {
      setMessage({ tone: "error", text: getUserFacingError(reason, t("receptionist.errPatientSearch")) });
    } finally {
      setSearching(false);
    }
  }

  const number = (found: PatientSearchResult) => found.uhid ?? found.thid ?? t("patient.uhidPending");

  if (patient) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-primary/30 bg-primary/5 p-3">
        <div className="min-w-0">
          <p className="font-medium">{patient.full_name}</p>
          <p className="font-mono text-xs text-muted-foreground">{number(patient)}</p>
        </div>
        <button type="button" onClick={() => onChange(null)} className="shrink-0 text-sm font-medium text-primary underline">
          {t("common.changePatient")}
        </button>
      </div>
    );
  }

  return (
    <div>
      <label htmlFor={id} className={LABEL}>{t("receptionist.findPatientUhidMobile")} *</label>
      <div className="mt-1 flex gap-2">
        <input
          id={id}
          name="patient_query"
          type="text"
          autoComplete="off"
          placeholder={t("receptionist.patientSearchPlaceholder")}
          value={term}
          onChange={(event) => {
            setTerm(event.target.value);
            setMessage(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") void search(event);
          }}
          aria-invalid={missing || message?.tone === "error" ? true : undefined}
          aria-describedby={[message && `${id}-message`, missing && `${id}-missing`].filter(Boolean).join(" ") || undefined}
          className="h-10 min-w-0 flex-1 rounded-md border border-border bg-card px-3 text-sm outline-none focus:ring-2 focus:ring-primary/20 aria-[invalid=true]:border-danger"
        />
        <button
          type="button"
          onClick={(event) => void search(event)}
          disabled={searching || !term.trim()}
          className="h-10 shrink-0 rounded-md border border-border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
        >
          {searching ? t("common.searching") : t("common.search")}
        </button>
      </div>
      {message ? (
        <p
          id={`${id}-message`}
          role={message.tone === "error" ? "alert" : "status"}
          className={message.tone === "error" ? FIELD_ERROR : "mt-1 text-xs text-muted-foreground"}
        >
          {message.text}
        </p>
      ) : null}
      {/* Also below "No patient matches": Save answered nothing there (QA 30 Dec 2026). */}
      {missing ? <p id={`${id}-missing`} role="alert" className={FIELD_ERROR}>{t("receptionist.errSelectPatient")}</p> : null}
      {results.length > 0 ? (
        <ul className="mt-2 max-h-40 divide-y divide-border overflow-y-auto rounded-md border border-border">
          {results.map((found) => (
            <li key={found.id}>
              <button
                type="button"
                onClick={() => {
                  onChange(found);
                  setResults([]);
                }}
                className="block w-full px-3 py-2 text-left text-sm hover:bg-muted"
              >
                <span className="block font-medium">{found.full_name}</span>
                <span className="block text-xs text-muted-foreground">
                  {t("receptionist.labelUhid")}: {number(found)}
                  {found.mobile_masked ? ` · ${t("receptionist.labelPhone")}: ${found.mobile_masked}` : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
