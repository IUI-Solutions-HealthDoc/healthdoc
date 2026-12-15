"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import { Printer, Scan, Check } from "lucide-react";

import { PatientAvatar } from "@/components/ui";
import { ApiError } from "@/lib/api";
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
  localToday,
  normaliseIndianMobileInput,
} from "./patientValidation";
import { PatientCardModal, type PatientCardData } from "./PatientCardModal";

type Props = {
  /** Rendered on each row when present — used by registration to offer a merge. */
  onSelect?: (patient: PatientSearchResult) => void;
  selectLabel?: string;
};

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

export function PatientSearch({ onSelect, selectLabel }: Props) {
  const { t } = useLocale();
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

  // The scan box is its own field: a scanned card must not overwrite, or be
  // overwritten by, the UHID the desk is typing into the search form.
  const [scanValue, setScanValue] = useState("");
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

  async function handleQuickScan(exactIdentifier: string) {
    // Scanners commonly add a prefix/suffix character or wrap lines; keep the
    // identifier itself. Anything that is not a UHID or THID gets told so
    // rather than an empty "no matches" (QA 12 Oct 2026, Scan & Find).
    const norm = exactIdentifier.trim().toUpperCase().replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, "").replace(/\s+/g, "");
    if (!norm) return;
    if (!isValidUhidInput(norm)) {
      setResults(null);
      setError(translate("receptionist.msg.scanFindTakesTheUhidOr"));
      return;
    }
    if (await runQuery({ uhid: norm }, 1)) setScanValue("");
  }

  const hasCriterion = Boolean(
    criteria.full_name?.trim() ||
      criteria.mobile?.trim() ||
      criteria.uhid?.trim() ||
      criteria.abha_number?.trim(),
  );
  const mobileInvalid = Boolean(
    criteria.mobile?.trim() && !normaliseIndianMobileInput(criteria.mobile),
  );
  const abhaInvalid = Boolean(
    criteria.abha_number?.trim() && !isValidAbhaInput(criteria.abha_number),
  );
  const uhidInvalid = Boolean(criteria.uhid?.trim() && !isValidUhidInput(criteria.uhid));
  const nameInvalid = Boolean(criteria.full_name?.trim() && !isValidPatientName(criteria.full_name));
  const ageInvalid = ageMode === "age" && Boolean(criteria.age_years?.trim()) &&
    !/^\d{1,3}$/.test(criteria.age_years!.trim());
  const nameNeedsDob = Boolean(
    criteria.full_name?.trim() && (ageMode === "dob" ? !criteria.dob : !criteria.age_years?.trim()),
  );
  const formInvalid = mobileInvalid || abhaInvalid || uhidInvalid || nameInvalid || nameNeedsDob || ageInvalid;
  const inputClass = (invalid: boolean) =>
    `w-full rounded-md border px-3 py-2 ${invalid ? "border-danger" : "border-border"}`;

  function set(field: keyof PatientSearchRequest, value: string) {
    setCriteria((current) => ({ ...current, [field]: value }));
  }

  async function search() {
    if (!hasCriterion || formInvalid) {
      setError(
        nameNeedsDob
          ? t("patient.dobRequiredForNameSearch")
          : t("patient.correctFields"),
      );
      return;
    }
    const sent = ageMode === "dob" ? { ...criteria, age_years: "" } : { ...criteria, dob: "" };
    const trimmed: PatientSearchRequest = Object.fromEntries(
      Object.entries(sent)
        .map(([key, value]) => [key, typeof value === "string" ? value.trim() : value])
        .filter(([, value]) => value !== "" && value !== undefined),
    );
    await runQuery(trimmed, 1);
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
      <div className="surface-card p-4 rounded-lg border border-primary/20 bg-primary/5 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
        <div className="flex items-center gap-2 text-primary">
          <Scan size={20} />
          <span className="text-sm font-semibold">{t("patient.scanBarcode")}</span>
        </div>
        <div className="flex-1 flex gap-2">
          <input
            type="text"
            name="scan_value"
            aria-label={t("patient.scanBarcode")}
            className="flex-1 rounded-md border border-border bg-card px-3 py-1.5 font-mono text-sm uppercase placeholder:normal-case placeholder:font-sans"
            placeholder={t("patient.scanHint")}
            value={scanValue}
            onChange={(e) => setScanValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleQuickScan(scanValue);
              }
            }}
          />
          <button
            type="button"
            onClick={() => void handleQuickScan(scanValue)}
            disabled={!scanValue.trim() || busy}
            className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            {t("patient.scanAndFind")}
          </button>
        </div>
      </div>

      <form onSubmit={run} className="surface-card space-y-4 p-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.name")}</span>
            <input
              name="full_name"
              className={inputClass(nameInvalid)}
              aria-invalid={nameInvalid}
              value={criteria.full_name ?? ""}
              onChange={(e) => set("full_name", e.target.value)}
              autoComplete="off"
            />
          </label>

          <div className="space-y-1 text-sm">
            <select
              name="age_mode"
              aria-label={`${t("field.dob")} / ${t("field.age")}`}
              className="bg-transparent text-muted-foreground"
              value={ageMode}
              onChange={(e) => setAgeMode(e.target.value as "dob" | "age")}
            >
              <option value="dob">{t("field.dob")}</option>
              <option value="age">{t("field.age")}</option>
            </select>
            {ageMode === "dob" ? (
              <input
                type="date"
                name="dob"
                aria-label={t("field.dob")}
                className={inputClass(nameNeedsDob)}
                aria-invalid={nameNeedsDob}
                value={criteria.dob ?? ""}
                max={today}
                onChange={(e) => set("dob", e.target.value)}
                required={Boolean(criteria.full_name?.trim())}
              />
            ) : (
              <input
                name="age_years"
                inputMode="numeric"
                maxLength={3}
                placeholder={t("receptionist.ui.aboutHowOldYears")}
                aria-label={t("field.age")}
                className={inputClass(nameNeedsDob || ageInvalid)}
                aria-invalid={nameNeedsDob || ageInvalid}
                value={criteria.age_years ?? ""}
                onChange={(e) => set("age_years", e.target.value)}
              />
            )}
          </div>

          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.mobile")}</span>
            <input
              name="mobile"
              className={inputClass(mobileInvalid)}
              aria-invalid={mobileInvalid}
              value={criteria.mobile ?? ""}
              onChange={(e) => set("mobile", e.target.value)}
              inputMode="tel"
              maxLength={18}
              placeholder={t("patient.mobilePlaceholder")}
              autoComplete="off"
            />
          </label>

          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.uhidThid")}</span>
            <input
              name="uhid"
              className={inputClass(uhidInvalid)}
              aria-invalid={uhidInvalid}
              value={criteria.uhid ?? ""}
              onChange={(e) => set("uhid", e.target.value)}
              autoComplete="off"
              placeholder={t("receptionist.ui.inDlDev00120260000014")}
            />
          </label>

          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.abha")}</span>
            <input
              name="abha_number"
              className={inputClass(abhaInvalid)}
              aria-invalid={abhaInvalid}
              value={criteria.abha_number ?? ""}
              onChange={(e) => set("abha_number", e.target.value)}
              inputMode="numeric"
              maxLength={20}
              autoComplete="off"
            />
          </label>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={!hasCriterion || formInvalid || busy}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy ? t("common.searching") : t("common.search")}
          </button>
          <button
            type="button"
            onClick={() => {
              requestSeq.current += 1;
              lastQuery.current = null;
              setCriteria(EMPTY);
              setResults(null);
              setError(null);
              setPage(1);
              setBusy(false);
            }}
            className="text-sm underline"
          >
            {t("common.clear")}
          </button>
          {!hasCriterion && (
            <span className="text-sm text-muted-foreground">{t("patient.enterCriterion")}</span>
          )}
          {nameNeedsDob ? (
            <span className="text-sm text-danger">{t("patient.dobRequiredWithName")}</span>
          ) : formInvalid ? (
            <span className="text-sm text-danger">{t("patient.checkFormats")}</span>
          ) : null}
        </div>
      </form>

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      {results && results.length === 0 && (
        <div className="surface-card p-6">
          <p className="text-sm text-muted-foreground">{t("patient.noMatches")}</p>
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
                    <PatientAvatar patientId={exactMatch.id} name={exactMatch.full_name} size="md" />
                    <div>
                      <p className="font-bold text-foreground text-base">{exactMatch.full_name}</p>
                      <p className="font-mono text-sm text-muted-foreground font-semibold">
                        {exactMatch.uhid ?? exactMatch.thid}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {sexLabel(t, exactMatch.sex)}
                        {exactMatch.age_years !== null ? ` · ${exactMatch.age_years}y` : ""}
                        {exactMatch.dob ? ` (DOB: ${exactMatch.dob})` : ""}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() =>
                        setCardPatient({
                          id: exactMatch.id,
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
                          <PatientAvatar patientId={patient.id} name={patient.full_name} size="sm" />
                          <span>{patient.full_name}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {sexLabel(t, patient.sex)}
                        {patient.age_years !== null ? ` · ${patient.age_years}y` : ""}
                        {patient.dob ? ` (DOB: ${patient.dob})` : ""}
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
