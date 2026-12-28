"use client";

/** Finding the open visit a theatre case is booked against. */
import { Search } from "lucide-react";
import { useState } from "react";

import { Highlight } from "@/components/ui/Highlight";
import type { AdmittableVisit } from "@/features/ipd/api/ipd";
import { api, getUserFacingError } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { formatAgeSexShort } from "@/lib/format-age";
import { useLocale } from "@/lib/i18n";

export type OtCandidate = AdmittableVisit & { admission_id?: string | null };

const visitDay = (visit: OtCandidate) => localToday(new Date(visit.visit_date));

/**
 * The visit each patient is here on now: the one they are admitted on, or
 * else their latest. An older visit left open looks the same in a search and
 * the case would be booked, and billed, to it.
 */
export function currentVisitIds(rows: OtCandidate[]): Set<string> {
  const current = new Map<string, OtCandidate>();
  for (const row of rows) {
    const best = current.get(row.patient_id);
    const better =
      !best ||
      (Boolean(row.admission_id) !== Boolean(best.admission_id)
        ? Boolean(row.admission_id)
        : row.visit_date > best.visit_date);
    if (better) current.set(row.patient_id, row);
  }
  return new Set([...current.values()].map((row) => row.visit_id));
}

export function TheatrePatientSearch({
  selected,
  onSelect,
  missing,
}: {
  selected: OtCandidate | null;
  onSelect: (visit: OtCandidate | null) => void;
  /** The form was submitted without a patient. */
  missing: boolean;
}) {
  const { locale, t } = useLocale();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<{ query: string; rows: OtCandidate[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function search() {
    const term = query.trim();
    if (term.length < 2) {
      setError(t("ot.searchMinChars"));
      return;
    }
    setError(null);
    setSearching(true);
    try {
      setFound({ query: term, rows: await api<OtCandidate[]>(`/ot/candidate-visits?q=${encodeURIComponent(term)}`) });
    } catch (err) {
      setFound(null);
      setError(getUserFacingError(err, t("ot.errSearch")));
    } finally {
      setSearching(false);
    }
  }

  const visitLine = (visit: OtCandidate) =>
    `${t(`visitType.${visit.visit_type}` as "visitType.opd")}, ${formatDate(visitDay(visit), locale)}`;

  if (selected) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
        <div>
          <p className="font-semibold">{selected.patient_name}</p>
          <p className="text-xs text-muted-foreground">
            {[
              selected.patient_identifier,
              formatAgeSexShort(selected.patient_age, selected.patient_sex ?? "unknown"),
              visitLine(selected),
              selected.admission_id ? t("ot.admitted") : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <button type="button" className="text-xs font-medium text-primary underline" onClick={() => onSelect(null)}>
          {t("common.changePatient")}
        </button>
      </div>
    );
  }

  const current = currentVisitIds(found?.rows ?? []);
  const invalid = Boolean(error) || missing;
  return (
    <div className="space-y-2">
      <label htmlFor="ot-patient-search" className="block text-sm font-medium">
        {t("ot.patientSearchLabel")} <span className="text-destructive">*</span>
      </label>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search aria-hidden className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            id="ot-patient-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              void search();
            }}
            placeholder={t("ot.patientSearchPlaceholder")}
            aria-invalid={invalid}
            aria-describedby={error ? "ot-patient-search-error" : undefined}
            className={`h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm ${invalid ? "border-destructive" : "border-input"}`}
          />
        </div>
        <button
          type="button"
          onClick={() => void search()}
          disabled={searching}
          className="h-10 rounded-md border border-primary px-4 text-sm font-semibold text-primary hover:bg-primary/5 disabled:opacity-50"
        >
          {t("common.search")}
        </button>
      </div>
      {error && (
        <p id="ot-patient-search-error" role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {found?.rows.length === 0 && <p className="text-sm text-muted-foreground">{t("ot.noCandidates")}</p>}
      {found && found.rows.length > 0 && (
        <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border">
          {found.rows.map((visit) => (
            <li key={visit.visit_id}>
              <button
                type="button"
                onClick={() => onSelect(visit)}
                className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-primary/5 focus-visible:bg-primary/5"
              >
                <span className="min-w-0">
                  <span className="block text-sm font-semibold">
                    <Highlight text={visit.patient_name} query={found.query} />
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    <Highlight
                      text={[visit.patient_identifier, visitLine(visit), visit.visit_number].filter(Boolean).join(" · ")}
                      query={found.query}
                    />
                  </span>
                </span>
                <span className="flex shrink-0 gap-1">
                  {visit.admission_id && (
                    <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs font-semibold text-sky-800">
                      {t("ot.admitted")}
                    </span>
                  )}
                  {current.has(visit.visit_id) ? (
                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800">
                      {t("ot.currentVisit")}
                    </span>
                  ) : (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">
                      {t("ot.olderVisit")}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
