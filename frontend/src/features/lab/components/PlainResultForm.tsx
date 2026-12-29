"use client";

import { useState, type FormEvent } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";
import { plainResultRows, typedRowsToResult, type TypedRow, type TypedRowsProblem } from "../result-rows";

const EMPTY: TypedRow = { name: "", value: "", unit: "", range: "" };

const PROBLEMS: Record<TypedRowsProblem, MessageKey> = {
  none: "lab.plain.errNone",
  incomplete: "lab.plain.errIncomplete",
  duplicate: "lab.plain.errDuplicate",
  reserved: "lab.plain.errReserved",
};

const CELL = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm";

/**
 * Result entry for a test without a template: parameter, value, unit and normal
 * range, as on a paper report. It replaced a box that wanted JSON.
 */
export function PlainResultForm({ testName, initialData, initialRemarks = "", submitLabel, busy, disabled = false, onSubmit }: {
  testName: string;
  /** The result being corrected. */
  initialData?: Record<string, unknown>;
  initialRemarks?: string;
  submitLabel: string;
  busy: boolean;
  disabled?: boolean;
  onSubmit: (data: Record<string, unknown>, remarks: string) => Promise<void>;
}) {
  const { t } = useLocale();
  const [rows, setRows] = useState<TypedRow[]>(() => {
    const current = initialData ? plainResultRows(initialData) : [];
    return current.length > 0
      ? current.map((row) => ({ name: row.name, value: row.value ?? "", unit: row.unit ?? "", range: row.reference_range ?? "" }))
      : [{ ...EMPTY, name: testName }];
  });
  const [remarks, setRemarks] = useState(initialRemarks);
  const [error, setError] = useState<string | null>(null);

  const patch = (index: number, change: Partial<TypedRow>) =>
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...change } : row)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = typedRowsToResult(rows);
    if ("problem" in result) {
      setError(t(PROBLEMS[result.problem]));
      return;
    }
    setError(null);
    await onSubmit(result.data, remarks);
  }

  const cell = (index: number, field: keyof TypedRow, label: MessageKey, placeholder?: MessageKey) => (
    <input
      aria-label={t("lab.plain.cellLabel", { field: t(label), row: index + 1 })}
      className={CELL}
      value={rows[index][field]}
      placeholder={placeholder ? t(placeholder) : undefined}
      autoComplete="off"
      onChange={(event) => patch(index, { [field]: event.target.value })}
    />
  );

  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <p className="text-xs text-muted-foreground">{t("lab.plain.hint")}</p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] border-collapse text-left">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="pb-1 pr-2 font-medium">{t("lab.rows.name")} *</th>
              <th className="w-28 pb-1 pr-2 font-medium">{t("lab.rows.value")} *</th>
              <th className="w-24 pb-1 pr-2 font-medium">{t("lab.rows.unit")}</th>
              <th className="w-32 pb-1 pr-2 font-medium">{t("lab.rows.range")}</th>
              <th className="w-10 pb-1"><span className="sr-only">{t("common.remove")}</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((_, index) => (
              <tr key={index}>
                <td className="py-1 pr-2">{cell(index, "name", "lab.rows.name")}</td>
                <td className="py-1 pr-2">{cell(index, "value", "lab.rows.value")}</td>
                <td className="py-1 pr-2">{cell(index, "unit", "lab.rows.unit", "lab.plain.unitExample")}</td>
                <td className="py-1 pr-2">{cell(index, "range", "lab.rows.range", "lab.plain.rangeExample")}</td>
                <td className="py-1">
                  {rows.length > 1 ? (
                    <button
                      type="button"
                      aria-label={t("lab.plain.removeRow", { row: index + 1 })}
                      onClick={() => setRows((current) => current.filter((_row, i) => i !== index))}
                      className="rounded p-1 text-muted-foreground hover:bg-muted"
                    >
                      ✕
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" onClick={() => setRows((current) => [...current, EMPTY])} className="text-sm font-medium text-primary underline">
        {t("lab.plain.addRow")}
      </button>
      <label className="block space-y-1">
        <span className="text-muted-foreground">{t("lab.ui.remarks")}</span>
        <textarea
          className="min-h-20 w-full rounded-md border border-border px-3 py-2"
          value={remarks}
          onChange={(event) => setRemarks(event.target.value)}
        />
      </label>
      {error ? <p role="alert" className="rounded-md bg-danger-muted p-3 text-danger">{error}</p> : null}
      <button
        type="submit"
        disabled={busy || disabled}
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
      >
        {busy ? t("lab.statusSaving") : submitLabel}
      </button>
    </form>
  );
}
