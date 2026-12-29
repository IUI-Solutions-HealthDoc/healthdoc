"use client";

import { useLocale, type MessageKey } from "@/lib/i18n";

/** One printed line of a result. Mirrors backend pathology/result_rows.py. */
export interface ResultRow {
  name: string;
  value: string | null;
  unit: string | null;
  reference_range: string | null;
  flag: string | null;
}

const FLAGS: Record<string, MessageKey> = {
  critical_low: "lab.flag.criticalLow",
  critical_high: "lab.flag.criticalHigh",
  abnormal_low: "lab.flag.low",
  abnormal_high: "lab.flag.high",
};

export function ResultRowsTable({ rows }: { rows: ResultRow[] }) {
  const { t } = useLocale();
  if (rows.length === 0) return <p className="text-xs text-muted-foreground">{t("lab.rows.none")}</p>;
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="print-table min-w-full border-collapse text-xs">
        <thead className="bg-muted text-left text-muted-foreground">
          <tr>
            <th className="px-3 py-1.5">{t("lab.rows.name")}</th>
            <th className="px-3 py-1.5 text-right">{t("lab.rows.value")}</th>
            <th className="px-3 py-1.5">{t("lab.rows.unit")}</th>
            <th className="px-3 py-1.5">{t("lab.rows.range")}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row, index) => (
            <tr key={`${row.name}-${index}`}>
              <td className="px-3 py-1.5 font-medium">{row.name}</td>
              <td className="px-3 py-1.5 text-right font-semibold tabular-nums">
                {row.value ?? "—"}
                {row.flag && FLAGS[row.flag] ? (
                  <span className={`ml-2 ${row.flag.startsWith("critical") ? "text-danger" : "text-warning"}`}>{t(FLAGS[row.flag])}</span>
                ) : null}
              </td>
              <td className="px-3 py-1.5 text-muted-foreground">{row.unit ?? "—"}</td>
              <td className="px-3 py-1.5 text-muted-foreground tabular-nums">{row.reference_range ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
