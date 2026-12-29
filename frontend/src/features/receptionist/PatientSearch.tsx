"use client";

import { useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, Printer } from "lucide-react";

import { PatientAvatar } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { localToday } from "@/lib/dates";
import { useLocale, translate } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";

import { searchPatients } from "./api";
import {
  MATCH_LABELS,
  isIdentityMatch,
  type PatientSearchRequest,
  type PatientSearchResult,
} from "./types";
import {
  isValidAbhaInput,
  isValidPatientName,
  isValidUhidInput,
  normaliseIndianMobileInput,
} from "./patientValidation";
import { BIRTH_INPUT, BirthField } from "./BirthField";
import { PatientCardModal, type PatientCardData } from "./PatientCardModal";
import { ageAndBirth } from "./ageText";

type Props = {
  /** Rendered on each row when present — used by registration to offer a merge. */
  onSelect?: (patient: PatientSearchResult) => void;
  selectLabel?: string;
  /** What to do next when nobody matches; it depends on the page. */
  emptyHint?: string;
};

type SearchTab = "identifier" | "name";

const noSubscription = () => () => {};
const noServerDate = () => undefined;

const EMPTY: PatientSearchRequest = {
  full_name: "",
  dob: "",
  mobile: "",
  uhid: "",
  abha_number: "",
  age_years: "",
};

function MatchBadge({ matchedOn, fields, score }: { matchedOn: string; fields?: string[]; score: number }) {
  const identity = isIdentityMatch(matchedOn);
  // A mobile hit whose name and DOB also match is a far stronger signal than
  // the mobile alone, and the desk needs to see that (QA 10 Oct 2026).
  const all = fields && fields.length ? fields : [matchedOn];
  return (
    <span
      title={translate("receptionist.msg.matchScoreValue", undefined, { value: score.toFixed(2) })}
      className={`rounded-full px-2 py-1 text-xs font-medium ${
        identity ? "bg-success-muted text-success" : "bg-warning-muted text-warning"
      }`}
    >
      {all.map((field) => MATCH_LABELS[field] ?? field).join(" · ")}
    </span>
  );
}

/** One label, one control, one line underneath for what is wrong with it. */
function SearchField({ id, label, error, children }: { id: string; label: string; error?: string | null; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <label htmlFor={id} className="block text-muted-foreground">{label}</label>
      {children}
      {error ? <p id={`${id}-error`} className="text-xs text-danger">{error}</p> : null}
    </div>
  );
}

/**
 * The identifier inside what a scanner typed. Scanners commonly add a prefix or
 * suffix character or wrap lines (QA 12 Oct 2026, Scan & Find).
 */
function cleanIdentifier(value: string): string {
  return value.trim().toUpperCase().replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, "").replace(/\s+/g, "");
}

export function PatientSearch({ onSelect, selectLabel, emptyHint }: Props) {
  const { t, locale } = useLocale();
  const formId = useId().replace(/:/g, "");
  const [tab, setTab] = useState<SearchTab>("identifier");
  // A half-typed number is not a mistake yet: a field is marked once it has
  // been left, or when Search is pressed.
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const identifierInput = useRef<HTMLInputElement>(null);
  const resolvedSelectLabel = selectLabel ?? t("common.select");
  const [criteria, setCriteria] = useState<PatientSearchRequest>(EMPTY);
  // Registration accepts an age when the date of birth is unknown, so search
  // must too, or those patients can only be found by mobile (QA 10 Oct 2026).
  const [ageMode, setAgeMode] = useState<"dob" | "age">("dob");
  const [results, setResults] = useState<PatientSearchResult[] | null>(null);
  const [total, setTotal] = useState(0);
  const [cardPatient, setCardPatient] = useState<PatientCardData | null>(null);
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 20;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Paging repeats the query that produced the rows on screen, not whatever
  // has been typed into the form since.
  const lastQuery = useRef<PatientSearchRequest | null>(null);
  const requestSeq = useRef(0);
  const today = useSyncExternalStore(noSubscription, localToday, noServerDate);

  async function runQuery(query: PatientSearchRequest, nextPage: number): Promise<boolean> {
    const seq = ++requestSeq.current;
    setBusy(true);
    setError(null);
    try {
      const response = await searchPatients(query, nextPage, PAGE_SIZE);
      if (seq !== requestSeq.current) return false;
      lastQuery.current = query;
      setResults(response.items);
      setTotal(response.total);
      setPage(nextPage);
      return true;
    } catch (reason) {
      if (seq !== requestSeq.current) return false;
      setError(
        reason instanceof ApiError
          ? reason.isModuleDisabled
            ? t("patient.searchDisabled")
            : reason.message
          : t("patient.searchFailed"),
      );
      setResults(null);
      return false;
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  }

  // Each tab is its own search; what was typed in the other one is kept but not sent.
  const typed = (field: keyof PatientSearchRequest) => String(criteria[field] ?? "").trim();
  const hasCriterion = tab === "identifier"
    ? Boolean(typed("uhid") || typed("mobile") || typed("abha_number"))
    : Boolean(typed("full_name"));
  const problems: Partial<Record<keyof PatientSearchRequest, string>> = {};
  if (tab === "identifier") {
    if (typed("uhid") && !isValidUhidInput(cleanIdentifier(typed("uhid")))) problems.uhid = t("patient.hintUhid");
    if (typed("mobile") && !normaliseIndianMobileInput(typed("mobile"))) problems.mobile = t("patient.hintMobile");
    if (typed("abha_number") && !isValidAbhaInput(typed("abha_number"))) problems.abha_number = t("patient.hintAbha");
  } else {
    if (typed("full_name") && !isValidPatientName(typed("full_name"))) problems.full_name = t("patient.hintName");
    if (ageMode === "dob") {
      if (typed("full_name") && !typed("dob")) problems.dob = t("patient.dobRequiredWithName");
    } else if (typed("age_years") ? !/^\d{1,3}$/.test(typed("age_years")) : typed("full_name")) {
      problems.age_years = typed("age_years") ? t("patient.hintAge") : t("patient.dobRequiredWithName");
    }
  }
  const shown = (field: keyof PatientSearchRequest) => (checked.has(field) ? problems[field] ?? null : null);
  const inputClass = (invalid: boolean) =>
    `h-10 w-full min-w-0 rounded-md border bg-card px-3 ${invalid ? "border-danger" : "border-border"}`;
  /** What every search box shares: its value, its marking and when to mark it. */
  const box = (field: keyof PatientSearchRequest) => ({
    id: `${formId}-${field}`,
    name: field,
    autoComplete: "off",
    value: criteria[field] === undefined ? "" : String(criteria[field]),
    "aria-invalid": Boolean(shown(field)),
    "aria-describedby": shown(field) ? `${formId}-${field}-error` : undefined,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => set(field, event.target.value),
    onBlur: () => setChecked((current) => new Set(current).add(field)),
  });

  function set(field: keyof PatientSearchRequest, value: string) {
    setCriteria((current) => ({ ...current, [field]: value }));
  }

  async function search() {
    if (!hasCriterion) return;
    if (Object.keys(problems).length > 0) {
      setChecked(new Set(Object.keys(problems)));
      setError(null);
      return;
    }
    const sent: PatientSearchRequest = tab === "identifier"
      ? { uhid: cleanIdentifier(typed("uhid")), mobile: typed("mobile"), abha_number: typed("abha_number") }
      : { full_name: typed("full_name"), ...(ageMode === "dob" ? { dob: typed("dob") } : { age_years: typed("age_years") }) };
    const query = Object.fromEntries(Object.entries(sent).filter(([, value]) => value)) as PatientSearchRequest;
    // The next card is scanned over this one, not after it.
    if ((await runQuery(query, 1)) && query.uhid) identifierInput.current?.select();
  }

  function clear() {
    requestSeq.current += 1;
    lastQuery.current = null;
    setCriteria(EMPTY);
    setChecked(new Set());
    setResults(null);
    setError(null);
    setPage(1);
    setBusy(false);
  }

  function turnPage(nextPage: number) {
    if (lastQuery.current) void runQuery(lastQuery.current, nextPage);
  }

  function run(event: React.FormEvent) {
    event.preventDefault();
    void search();
  }

  const matchLabel =
    total === 1
      ? t("patient.matches", { count: total })
      : t("patient.matches_plural", { count: total });

  return (
    <section className="space-y-6">
      <form onSubmit={run} noValidate className="surface-card">
        <div role="tablist" aria-label={t("patient.searchBy")} className="flex flex-wrap gap-1 border-b border-border px-4 pt-3">
          {(["identifier", "name"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              id={`${formId}-tab-${value}`}
              aria-selected={tab === value}
              aria-controls={`${formId}-panel`}
              onClick={() => { setTab(value); setError(null); }}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${
                tab === value ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {t(value === "identifier" ? "patient.tabIdentifier" : "patient.tabName")}
            </button>
          ))}
        </div>

        <div id={`${formId}-panel`} role="tabpanel" aria-labelledby={`${formId}-tab-${tab}`} className="space-y-4 p-5">
          {tab === "identifier" ? (
            <div className="grid gap-4 md:grid-cols-3">
              <SearchField id={`${formId}-uhid`} label={t("patient.fieldIdentifier")} error={shown("uhid")}>
                <input
                  {...box("uhid")}
                  ref={identifierInput}
                  className={`${inputClass(Boolean(shown("uhid")))} font-mono uppercase placeholder:font-sans placeholder:normal-case`}
                  placeholder={t("patient.identifierPlaceholder")}
                />
              </SearchField>
              <SearchField id={`${formId}-mobile`} label={t("patient.fieldMobile")} error={shown("mobile")}>
                <input
                  {...box("mobile")}
                  className={inputClass(Boolean(shown("mobile")))}
                  inputMode="tel"
                  maxLength={18}
                  placeholder={t("patient.mobilePlaceholder")}
                />
              </SearchField>
              <SearchField id={`${formId}-abha_number`} label={t("field.abha")} error={shown("abha_number")}>
                <input
                  {...box("abha_number")}
                  className={inputClass(Boolean(shown("abha_number")))}
                  inputMode="numeric"
                  maxLength={20}
                  placeholder={t("patient.abhaPlaceholder")}
                />
              </SearchField>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              <SearchField id={`${formId}-full_name`} label={`${t("patient.fieldName")} *`} error={shown("full_name")}>
                <input {...box("full_name")} className={inputClass(Boolean(shown("full_name")))} />
              </SearchField>
              <SearchField
                id={ageMode === "dob" ? `${formId}-dob` : `${formId}-age_years`}
                label={`${t("patient.fieldBirth")} *`}
                error={shown(ageMode === "dob" ? "dob" : "age_years")}
              >
                <BirthField
                  mode={ageMode}
                  onMode={setAgeMode}
                  invalid={Boolean(shown(ageMode === "dob" ? "dob" : "age_years"))}
                >
                  {ageMode === "dob" ? (
                    <input {...box("dob")} type="date" max={today} className={BIRTH_INPUT} />
                  ) : (
                    <input
                      {...box("age_years")}
                      inputMode="numeric"
                      maxLength={3}
                      placeholder={t("receptionist.ui.aboutHowOldYears")}
                      className={BIRTH_INPUT}
                    />
                  )}
                </BirthField>
              </SearchField>
            </div>
          )}

          {/* Pressing a button keeps the typed box focused: leaving it shows its
              error, which would move the button away before the click lands. */}
          <div className="flex flex-wrap items-center gap-3" onMouseDown={(event) => event.preventDefault()}>
            <button
              type="submit"
              disabled={!hasCriterion || busy}
              className="h-10 rounded-md bg-primary px-5 text-sm font-medium text-white disabled:opacity-50"
            >
              {busy ? t("common.searching") : t("common.search")}
            </button>
            <button type="button" onClick={clear} className="h-10 rounded-md border border-border px-4 text-sm font-medium hover:bg-muted">
              {t("common.clear")}
            </button>
            {!hasCriterion ? (
              <span className="text-sm text-muted-foreground">
                {t(tab === "identifier" ? "patient.enterCriterion" : "patient.enterName")}
              </span>
            ) : null}
          </div>
        </div>
      </form>

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      {results && results.length === 0 && (
        <div className="surface-card p-6">
          <p className="text-sm font-medium">{t("patient.noMatches")}</p>
          <p className="mt-1 text-sm text-muted-foreground">{emptyHint ?? t("patient.noMatchesHint")}</p>
        </div>
      )}

      {results && results.length > 0 && (() => {
        const exactMatch =
          results.length === 1 && isIdentityMatch(results[0].matched_on) ? results[0] : null;

        return (
          <div className="space-y-4">
            {exactMatch && (
              <div className="surface-card border-2 border-emerald-500/40 bg-emerald-50/30 p-5 shadow-sm dark:bg-emerald-950/20">
                <div className="flex items-center justify-between border-b border-emerald-200/60 pb-3 dark:border-emerald-800/40">
                  <div className="flex items-center gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-600 text-white">
                      <Check size={14} />
                    </span>
                    <h3 className="font-semibold text-emerald-900 dark:text-emerald-200">
                      {t("patient.exactMatch")}
                    </h3>
                  </div>
                  <MatchBadge matchedOn={exactMatch.matched_on} fields={exactMatch.matched_fields} score={exactMatch.match_score} />
                </div>

                {exactMatch.matched_on === "merged_identifier" && (
                  <div className="mt-3 rounded bg-blue-50 p-2.5 text-xs text-blue-800 border border-blue-200">
                    <strong>{t("receptionist.ui.notice")}</strong>{" "}{t("receptionist.ui.thisPatientCardWasMergedFrom")}{" "}
                    <span className="font-mono font-semibold">{exactMatch.merged_from_uhid}</span>{t("receptionist.ui.displayingTheActiveCanonicalRecord")}</div>
                )}

                {exactMatch.thid && !exactMatch.uhid && (
                  <div className="mt-3 rounded bg-amber-50 p-2.5 text-xs text-amber-800 border border-amber-200">
                    <strong>{t("receptionist.ui.provisionalEmergencyRecordThid")}</strong>{" "}{t("receptionist.ui.thisPatientHasATemporaryEmergency")}</div>
                )}

                <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5">
                    <PatientAvatar patientId={exactMatch.id} photoFileId={exactMatch.photo_file_id} name={exactMatch.full_name} size="md" />
                    <div>
                      <p className="font-bold text-foreground text-base">{exactMatch.full_name}</p>
                      <p className="font-mono text-sm text-muted-foreground font-semibold">
                        {exactMatch.uhid ?? exactMatch.thid}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {sexLabel(t, exactMatch.sex)}
                        {ageAndBirth(t, locale, exactMatch)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() =>
                        setCardPatient({
                          id: exactMatch.id,
                          photo_file_id: exactMatch.photo_file_id,
                          full_name: exactMatch.full_name,
                          uhid: exactMatch.uhid,
                          thid: exactMatch.thid,
                          sex: exactMatch.sex,
                          age_years: exactMatch.age_years,
                          dob: exactMatch.dob,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3.5 py-1.5 text-sm font-medium hover:bg-muted"
                    >
                      <Printer size={15} />
                      {t("card.print")}
                    </button>
                    {onSelect && (
                      <button
                        type="button"
                        onClick={() => onSelect(exactMatch)}
                        className="rounded-md bg-emerald-600 px-4 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700"
                      >
                        {resolvedSelectLabel}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="surface-card overflow-hidden">
              <div className="border-b border-border px-6 py-4">
                <h2 className="text-lg font-semibold">{matchLabel}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{t("patient.matchesHint")}</p>
              </div>

              <table className="min-w-full border-collapse">
                <thead className="bg-muted">
                  <tr>
                    <th className="px-4 py-3 text-left">{t("field.uhidThid")}</th>
                    <th className="px-4 py-3 text-left">{t("field.name")}</th>
                    <th className="px-4 py-3 text-left">{t("common.sexAge")}</th>
                    <th className="px-4 py-3 text-left">{t("field.mobile")}</th>
                    <th className="px-4 py-3 text-left">{t("common.matchedOn")}</th>
                    <th className="px-4 py-3 text-right">{t("common.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((patient) => (
                    <tr key={patient.id} className="border-b border-border last:border-none">
                      <td className="px-4 py-3 font-mono text-sm">
                        {patient.uhid ?? patient.thid ?? "—"}
                      </td>
                      <td className="px-4 py-3 font-medium">
                        <div className="flex items-center gap-2.5">
                          <PatientAvatar patientId={patient.id} photoFileId={patient.photo_file_id} name={patient.full_name} size="sm" />
                          <span>{patient.full_name}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {sexLabel(t, patient.sex)}
                        {ageAndBirth(t, locale, patient)}
                      </td>
                      <td className="px-4 py-3 text-sm">{patient.mobile_masked ?? "—"}</td>
                      <td className="px-4 py-3">
                        <MatchBadge matchedOn={patient.matched_on} fields={patient.matched_fields} score={patient.match_score} />
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setCardPatient({
                                id: patient.id,
                                photo_file_id: patient.photo_file_id,
                                full_name: patient.full_name,
                                uhid: patient.uhid,
                                thid: patient.thid,
                                sex: patient.sex,
                                age_years: patient.age_years,
                                dob: patient.dob,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                            title={t("patient.printCardTitle")}
                          >
                            <Printer size={13} />
                            {t("patient.card")}
                          </button>
                          {onSelect && (
                            <button
                              type="button"
                              onClick={() => onSelect(patient)}
                              className="text-sm font-medium text-primary underline hover:text-primary/80"
                            >
                              {resolvedSelectLabel}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {total > PAGE_SIZE && (
                <div className="flex items-center justify-center gap-3 border-t border-border py-3">
                  <button
                    type="button"
                    className="rounded-md border border-border px-3 py-1 text-sm disabled:opacity-50"
                    disabled={busy || page <= 1}
                    onClick={() => turnPage(page - 1)}
                  >
                    {t("common.previous")}
                  </button>
                  <span className="text-xs text-muted-foreground">
                    {t("patient.pageOf", {
                      page,
                      total: Math.max(1, Math.ceil(total / PAGE_SIZE)),
                    })}
                  </span>
                  <button
                    type="button"
                    className="rounded-md border border-border px-3 py-1 text-sm disabled:opacity-50"
                    disabled={busy || page >= Math.ceil(total / PAGE_SIZE)}
                    onClick={() => turnPage(page + 1)}
                  >
                    {t("common.next")}
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {cardPatient && (
        <PatientCardModal
          open={Boolean(cardPatient)}
          onClose={() => setCardPatient(null)}
          patient={cardPatient}
        />
      )}
    </section>
  );
}

export default PatientSearch;
