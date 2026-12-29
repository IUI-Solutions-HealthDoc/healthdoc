"use client";

import type { ReactNode } from "react";
import { AlertCircle, Search } from "lucide-react";

import { useLocale } from "@/lib/i18n";

/**
 * The request for what was typed into a one-box patient search: a mobile
 * number however it was spaced, otherwise the number on the patient's card.
 * There is no name search here, so the box doesn't offer one.
 */
export function patientQuery(term: string): { mobile: string } | { uhid: string } {
  const text = term.trim();
  return /^\+?[\d\s-]+$/.test(text) ? { mobile: text.replace(/[\s-]/g, "") } : { uhid: text };
}

/**
 * The one search box used by Maternal and child health, Immunization and
 * Clinical forms. Each had its own, with its own size, wording and button
 * (bug sheet, 29 Dec 2026).
 */
export function PatientSearchBar({ value, onChange, onSubmit, busy, error, children }: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  busy: boolean;
  error?: string | null;
  /** Shown beside the box, for example the patient already chosen. */
  children?: ReactNode;
}) {
  const { t } = useLocale();
  return (
    <div className="space-y-2 rounded-2xl border border-border bg-card p-4 shadow-sm">
      <div className="flex flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-center">
        <form onSubmit={onSubmit} noValidate className="flex flex-1 gap-2">
          <div className="relative flex-1">
            <Search aria-hidden className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              autoComplete="off"
              aria-label={t("common.patientSearchLabel")}
              aria-invalid={error ? true : undefined}
              placeholder={t("common.patientSearchPlaceholder")}
              value={value}
              onChange={(event) => onChange(event.target.value)}
              className="w-full rounded-xl border border-input bg-background py-2 pl-9 pr-4 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="shrink-0 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {busy ? t("common.searching") : t("common.findPatient")}
          </button>
        </form>
        {children}
      </div>
      {error ? (
        <p role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <AlertCircle aria-hidden className="h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      ) : null}
    </div>
  );
}
