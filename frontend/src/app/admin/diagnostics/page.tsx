"use client";

/**
 * Diagnostics for the administrator (0106): the hospital's list of pathology
 * tests and imaging studies, each in-house or sent to a named partner, and the
 * register of everything ordered with how much of it went out. A failed load
 * says so: an empty table would read as "nothing was ordered".
 */
import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { ApiError } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";
import {
  RADIOLOGY_MODALITIES,
  createDiagnosticTest,
  getDiagnosticRegister,
  listDiagnosticTests,
  updateDiagnosticTest,
  type DiagnosticCategory,
  type DiagnosticRegister,
  type DiagnosticTest,
  type ProcessingSite,
  type RadiologyModality,
} from "@/features/diagnostics/api";

const MODALITY_KEYS: Record<RadiologyModality, MessageKey> = {
  xray: "diagnostics.modality.xray",
  usg: "diagnostics.modality.usg",
  ct: "diagnostics.modality.ct",
  mri: "diagnostics.modality.mri",
  mammo: "diagnostics.modality.mammo",
};

const SAMPLE_TYPES = ["blood", "serum", "plasma", "urine", "stool", "sputum", "swab", "csf", "fluid", "tissue"] as const;
const SAMPLE_TYPE_KEYS: Record<string, MessageKey> = {
  blood: "diagnostics.sampleType.blood",
  serum: "diagnostics.sampleType.serum",
  plasma: "diagnostics.sampleType.plasma",
  urine: "diagnostics.sampleType.urine",
  stool: "diagnostics.sampleType.stool",
  sputum: "diagnostics.sampleType.sputum",
  swab: "diagnostics.sampleType.swab",
  csf: "diagnostics.sampleType.csf",
  fluid: "diagnostics.sampleType.fluid",
  tissue: "diagnostics.sampleType.tissue",
};

function istToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function shiftDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const EMPTY_DRAFT = {
  code: "", name: "", category: "pathology" as DiagnosticCategory, modality: "xray" as RadiologyModality,
  sample_type: "blood", processing: "in_house" as ProcessingSite, partner_lab: "", turnaround_hours: "", price: "",
};

export default function Page() {
  const { t, locale } = useLocale();
  const sampleLabel = (v: string) => (v in SAMPLE_TYPE_KEYS ? t(SAMPLE_TYPE_KEYS[v]) : v);
  const [tests, setTests] = useState<DiagnosticTest[] | null>(null);
  const [testsError, setTestsError] = useState<string | null>(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [partners, setPartners] = useState<Record<string, string>>({});

  const [dateTo, setDateTo] = useState(istToday);
  const [dateFrom, setDateFrom] = useState(() => shiftDays(istToday(), -6));
  const [category, setCategory] = useState<DiagnosticCategory | "">("");
  const [processing, setProcessing] = useState<ProcessingSite | "">("");
  const [register, setRegister] = useState<DiagnosticRegister | null>(null);
  const [registerError, setRegisterError] = useState<string | null>(null);

  const loadTests = useCallback(async () => {
    try {
      setTests(await listDiagnosticTests(undefined, true));
      setTestsError(null);
    } catch (reason) {
      setTests(null);
      setTestsError(reason instanceof ApiError ? reason.message : t("diagnostics.errLoad"));
    }
  }, [t]);

  const loadRegister = useCallback(async () => {
    try {
      setRegister(await getDiagnosticRegister({ dateFrom, dateTo, category, processing }));
      setRegisterError(null);
    } catch (reason) {
      setRegister(null);
      setRegisterError(reason instanceof ApiError ? reason.message : t("diagnostics.errLoad"));
    }
  }, [dateFrom, dateTo, category, processing, t]);

  useEffect(() => { void loadTests(); }, [loadTests]);
  useEffect(() => { void loadRegister(); }, [loadRegister]);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      setMessage(done);
      await loadTests();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("diagnostics.errSave"));
    } finally {
      setBusy(false);
    }
  }

  const canAdd =
    draft.code.trim() && draft.name.trim() && (draft.processing === "in_house" || draft.partner_lab.trim());

  const add = () => run(async () => {
    await createDiagnosticTest({
      code: draft.code.trim(),
      name: draft.name.trim(),
      category: draft.category,
      modality: draft.category === "radiology" ? draft.modality : null,
      sample_type: draft.category === "pathology" ? draft.sample_type : null,
      processing: draft.processing,
      partner_lab: draft.processing === "outsourced" ? draft.partner_lab.trim() : null,
      turnaround_hours: draft.turnaround_hours ? Number.parseInt(draft.turnaround_hours, 10) : null,
      price: draft.price.trim() || null,
    });
    setDraft(EMPTY_DRAFT);
  }, t("diagnostics.added", { name: draft.name.trim() }));

  const setSite = (test: DiagnosticTest, site: ProcessingSite) => {
    const partner = (partners[test.id] ?? test.partner_lab ?? "").trim();
    return run(
      () => updateDiagnosticTest(test.id, site === "outsourced" ? { processing: site, partner_lab: partner } : { processing: site }),
      t("diagnostics.saved", { name: test.name }),
    );
  };

  const toggleActive = (test: DiagnosticTest) =>
    run(() => updateDiagnosticTest(test.id, { is_active: !test.is_active }), t("diagnostics.saved", { name: test.name }));

  const s = register?.summary;

  return (
    <PageShell>
      <PageHeader title={t("diagnostics.title")} subtitle={t("diagnostics.intro")} />

      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      {message ? <p role="status" className="text-sm text-success">{message}</p> : null}

      <section className="surface-card space-y-4 p-5">
        <h2 className="text-lg font-semibold">{t("diagnostics.registerTitle")}</h2>
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label htmlFor="diag-reg-from">
            <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.from")}</span>
            <input id="diag-reg-from" name="register_date_from" type="date" value={dateFrom} max={dateTo} onChange={(e) => setDateFrom(e.target.value)}
              className="mt-1.5 h-9 rounded-md border border-border bg-card px-2.5 text-sm" />
          </label>
          <label htmlFor="diag-reg-to">
            <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.to")}</span>
            <input id="diag-reg-to" name="register_date_to" type="date" value={dateTo} min={dateFrom} onChange={(e) => setDateTo(e.target.value)}
              className="mt-1.5 h-9 rounded-md border border-border bg-card px-2.5 text-sm" />
          </label>
          <label htmlFor="diag-reg-category">
            <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.category")}</span>
            <select id="diag-reg-category" name="register_category" value={category} onChange={(e) => setCategory(e.target.value as DiagnosticCategory | "")}
              className="mt-1.5 h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm">
              <option value="">{t("diagnostics.all")}</option>
              <option value="pathology">{t("diagnostics.pathology")}</option>
              <option value="radiology">{t("diagnostics.radiology")}</option>
            </select>
          </label>
          <label htmlFor="diag-reg-processing">
            <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.where")}</span>
            <select id="diag-reg-processing" name="register_processing" value={processing} onChange={(e) => setProcessing(e.target.value as ProcessingSite | "")}
              className="mt-1.5 h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm">
              <option value="">{t("diagnostics.all")}</option>
              <option value="in_house">{t("diagnostics.inHouse")}</option>
              <option value="outsourced">{t("diagnostics.outsourced")}</option>
            </select>
          </label>
        </div>

        {registerError ? <p role="alert" className="text-sm text-danger">{registerError}</p> : null}
        {s ? (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              {([
                ["diagnostics.total", s.total],
                ["diagnostics.inHouse", s.in_house],
                ["diagnostics.outsourced", s.outsourced],
                ["diagnostics.pending", s.pending],
                ["diagnostics.completed", s.completed],
              ] as [MessageKey, number][]).map(([key, value]) => (
                <div key={key} className="rounded-md border border-border p-3">
                  <div className="text-xs text-muted-foreground">{t(key)}</div>
                  <div className="text-2xl font-semibold">{value}</div>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-6 text-sm">
              <div>
                <span className="font-medium">{t("diagnostics.pathology")}:</span> {s.by_category.pathology ?? 0}
                {" · "}
                <span className="font-medium">{t("diagnostics.radiology")}:</span> {s.by_category.radiology ?? 0}
              </div>
              {Object.keys(s.by_modality).length ? (
                <div>
                  {Object.entries(s.by_modality).map(([m, n]) => (
                    <span key={m} className="mr-3">
                      {MODALITY_KEYS[m as RadiologyModality] ? t(MODALITY_KEYS[m as RadiologyModality]) : m}: {n}
                    </span>
                  ))}
                </div>
              ) : null}
              {Object.keys(s.by_partner).length ? (
                <div>
                  <span className="font-medium">{t("diagnostics.partners")}:</span>{" "}
                  {Object.entries(s.by_partner).map(([p, n]) => `${p} (${n})`).join(", ")}
                </div>
              ) : null}
            </div>
            {register && register.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("diagnostics.noneOrdered")}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full border-collapse text-sm">
                  <thead className="bg-muted">
                    <tr>
                      <th className="px-3 py-2 text-left">{t("diagnostics.ordered")}</th>
                      <th className="px-3 py-2 text-left">{t("diagnostics.patient")}</th>
                      <th className="px-3 py-2 text-left">{t("diagnostics.test")}</th>
                      <th className="px-3 py-2 text-left">{t("diagnostics.doctor")}</th>
                      <th className="px-3 py-2 text-left">{t("common.status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {register?.items.map((row) => (
                      <tr key={row.item_id} className="border-b border-border">
                        <td className="px-3 py-2 whitespace-nowrap">
                          {new Date(row.ordered_at).toLocaleString(locale === "hi" ? "hi-IN" : "en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}
                        </td>
                        <td className="px-3 py-2">
                          {row.patient_name ?? "—"}
                          <div className="font-mono text-xs text-muted-foreground">{row.patient_uhid}</div>
                        </td>
                        <td className="px-3 py-2">
                          {row.test_name}
                          {row.modality && MODALITY_KEYS[row.modality as RadiologyModality]
                            ? <span className="ml-1 text-xs text-muted-foreground">({t(MODALITY_KEYS[row.modality as RadiologyModality])})</span>
                            : null}
                          <OutsourcedBadge processing={row.processing} partner={row.partner_lab} />
                          <div className="font-mono text-xs text-muted-foreground">{row.accession_number}</div>
                        </td>
                        <td className="px-3 py-2">{row.ordered_by_name ?? "—"}</td>
                        <td className="px-3 py-2 capitalize">{row.status.replaceAll("_", " ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {register?.truncated ? <p className="mt-2 text-xs text-amber-800">{t("diagnostics.truncated")}</p> : null}
              </div>
            )}
          </>
        ) : !registerError ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
      </section>

      <section className="surface-card space-y-4 p-5">
        <h2 className="text-lg font-semibold">{t("diagnostics.listTitle")}</h2>
        <p className="text-sm text-muted-foreground">{t("diagnostics.listIntro")}</p>
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label htmlFor="diag-draft-code">
            <span className="block text-muted-foreground">{t("diagnostics.code")}</span>
            <input id="diag-draft-code" name="test_code" value={draft.code} maxLength={30} onChange={(e) => setDraft({ ...draft, code: e.target.value })}
              placeholder="CBC" className="mt-1 w-24 rounded-md border border-border px-2 py-2" />
          </label>
          <label htmlFor="diag-draft-name">
            <span className="block text-muted-foreground">{t("diagnostics.name")}</span>
            <input id="diag-draft-name" name="test_name" value={draft.name} maxLength={160} onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              className="mt-1 w-56 rounded-md border border-border px-2 py-2" />
          </label>
          <label htmlFor="diag-draft-category">
            <span className="block text-muted-foreground">{t("diagnostics.category")}</span>
            <select id="diag-draft-category" name="test_category" value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as DiagnosticCategory })}
              className="mt-1 rounded-md border border-border px-2 py-2">
              <option value="pathology">{t("diagnostics.pathology")}</option>
              <option value="radiology">{t("diagnostics.radiology")}</option>
            </select>
          </label>
          {draft.category === "radiology" ? (
            <label htmlFor="diag-draft-modality">
              <span className="block text-muted-foreground">{t("diagnostics.modality")}</span>
              <select id="diag-draft-modality" name="test_modality" value={draft.modality} onChange={(e) => setDraft({ ...draft, modality: e.target.value as RadiologyModality })}
                className="mt-1 rounded-md border border-border px-2 py-2">
                {RADIOLOGY_MODALITIES.map((m) => <option key={m} value={m}>{t(MODALITY_KEYS[m])}</option>)}
              </select>
            </label>
          ) : (
            <label htmlFor="diag-draft-sample">
              <span className="block text-muted-foreground">{t("diagnostics.sample")}</span>
              <select id="diag-draft-sample" name="test_sample_type" value={draft.sample_type} onChange={(e) => setDraft({ ...draft, sample_type: e.target.value })}
                className="mt-1 rounded-md border border-border px-2 py-2">
                {SAMPLE_TYPES.map((v) => <option key={v} value={v}>{sampleLabel(v)}</option>)}
              </select>
            </label>
          )}
          <label htmlFor="diag-draft-processing">
            <span className="block text-muted-foreground">{t("diagnostics.where")}</span>
            <select id="diag-draft-processing" name="test_processing" value={draft.processing} onChange={(e) => setDraft({ ...draft, processing: e.target.value as ProcessingSite })}
              className="mt-1 rounded-md border border-border px-2 py-2">
              <option value="in_house">{t("diagnostics.inHouse")}</option>
              <option value="outsourced">{t("diagnostics.outsourced")}</option>
            </select>
          </label>
          {draft.processing === "outsourced" ? (
            <label htmlFor="diag-draft-partner">
              <span className="block text-muted-foreground">{t("diagnostics.partnerLab")}</span>
              <input id="diag-draft-partner" name="test_partner_lab" value={draft.partner_lab} maxLength={160} onChange={(e) => setDraft({ ...draft, partner_lab: e.target.value })}
                className="mt-1 w-48 rounded-md border border-border px-2 py-2" />
            </label>
          ) : null}
          <label htmlFor="diag-draft-tat">
            <span className="block text-muted-foreground">{t("diagnostics.tatHours")}</span>
            <input id="diag-draft-tat" name="test_turnaround_hours" value={draft.turnaround_hours} inputMode="numeric" onChange={(e) => setDraft({ ...draft, turnaround_hours: e.target.value.replace(/\D/g, "") })}
              className="mt-1 w-20 rounded-md border border-border px-2 py-2" />
          </label>
          <label htmlFor="diag-draft-price">
            <span className="block text-muted-foreground">{t("diagnostics.price")}</span>
            <input id="diag-draft-price" name="test_price" value={draft.price} inputMode="decimal" onChange={(e) => setDraft({ ...draft, price: e.target.value.replace(/[^\d.]/g, "") })}
              className="mt-1 w-24 rounded-md border border-border px-2 py-2" />
          </label>
          <button type="button" disabled={busy || !canAdd} onClick={() => void add()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            {t("diagnostics.add")}
          </button>
        </div>

        {testsError ? <p role="alert" className="text-sm text-danger">{testsError}</p> : null}
        {tests === null && !testsError ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
        {tests && tests.length === 0 ? <p className="text-sm text-amber-800">{t("diagnostics.emptyList")}</p> : null}
        {tests && tests.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse text-sm">
              <thead className="bg-muted">
                <tr>
                  <th className="px-3 py-2 text-left">{t("diagnostics.code")}</th>
                  <th className="px-3 py-2 text-left">{t("diagnostics.name")}</th>
                  <th className="px-3 py-2 text-left">{t("diagnostics.category")}</th>
                  <th className="px-3 py-2 text-left">{t("diagnostics.where")}</th>
                  <th className="px-3 py-2 text-left">{t("diagnostics.partnerLab")}</th>
                  <th className="px-3 py-2 text-right">{t("diagnostics.price")}</th>
                  <th className="px-3 py-2 text-left">{t("common.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {tests.map((test) => (
                  <tr key={test.id} className={`border-b border-border ${test.is_active ? "" : "opacity-50"}`}>
                    <td className="px-3 py-2 font-mono">{test.code}</td>
                    <td className="px-3 py-2">{test.name}</td>
                    <td className="px-3 py-2">
                      {test.category === "pathology" ? t("diagnostics.pathology") : t("diagnostics.radiology")}
                      {test.modality ? ` · ${t(MODALITY_KEYS[test.modality])}` : test.sample_type ? ` · ${sampleLabel(test.sample_type)}` : ""}
                    </td>
                    <td className="px-3 py-2">
                      <select id={`diag-row-proc-${test.id}`} name={`processing_${test.id}`} value={test.processing} disabled={busy}
                        onChange={(e) => void setSite(test, e.target.value as ProcessingSite)}
                        aria-label={t("diagnostics.where")}
                        className="rounded-md border border-border px-2 py-1">
                        <option value="in_house">{t("diagnostics.inHouse")}</option>
                        <option value="outsourced" disabled={!(partners[test.id] ?? test.partner_lab ?? "").trim()}>
                          {t("diagnostics.outsourced")}
                        </option>
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      <input id={`diag-row-partner-${test.id}`} name={`partner_${test.id}`} value={partners[test.id] ?? test.partner_lab ?? ""} maxLength={160}
                        onChange={(e) => setPartners((p) => ({ ...p, [test.id]: e.target.value }))}
                        onBlur={() => {
                          const typed = (partners[test.id] ?? "").trim();
                          if (test.processing === "outsourced" && typed && typed !== test.partner_lab) {
                            void run(() => updateDiagnosticTest(test.id, { partner_lab: typed }), t("diagnostics.saved", { name: test.name }));
                          }
                        }}
                        placeholder={t("diagnostics.partnerHint")}
                        aria-label={t("diagnostics.partnerLab")}
                        className="w-48 rounded-md border border-border px-2 py-1" />
                    </td>
                    <td className="px-3 py-2 text-right">{test.price ? `₹${test.price}` : "—"}</td>
                    <td className="px-3 py-2">
                      <button type="button" disabled={busy} onClick={() => void toggleActive(test)} className="text-xs underline disabled:opacity-50">
                        {test.is_active ? t("diagnostics.deactivate") : t("diagnostics.activate")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </PageShell>
  );
}
