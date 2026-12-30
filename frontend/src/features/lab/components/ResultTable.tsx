"use client";

import { plainResultRows } from "../result-rows";
import { ResultRowsTable } from "./ResultRowsTable";

type EvaluatedAnalyteRow = {
  value?: unknown;
  unit?: string | null;
  flag?: string;
  analyte_name?: string;
  reference_low?: number | null;
  reference_high?: number | null;
  delta_pct?: number | null;
  delta_warning?: boolean;
};

/** What the lab stored for one result, with its flags where the test has a template. */
export function ResultTable({ data }: { data: Record<string, unknown> }) {
  const analytes =
    data._analytes && typeof data._analytes === "object" && !Array.isArray(data._analytes)
      ? (data._analytes as Record<string, EvaluatedAnalyteRow>)
      : null;
  const structured = analytes ? Object.entries(analytes) : [];

  if (structured.length > 0) {
    return (
      <div className="mt-3 overflow-x-auto rounded-md border border-border">
        <table className="min-w-full border-collapse text-xs">
          <thead className="bg-muted text-left text-muted-foreground">
            <tr>
              <th className="px-3 py-1.5">Parameter</th>
              <th className="px-3 py-1.5 text-right">Value</th>
              <th className="px-3 py-1.5">Unit</th>
              <th className="px-3 py-1.5">Reference</th>
              <th className="px-3 py-1.5">Flag</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {structured.map(([code, info]) => {
              const flag = info.flag ?? "normal";
              const isCrit = flag.startsWith("critical");
              const isAbn = flag.startsWith("abnormal");
              const ref =
                info.reference_low != null || info.reference_high != null
                  ? `${info.reference_low ?? ""} – ${info.reference_high ?? ""}`.trim()
                  : "—";
              return (
                <tr key={code}>
                  <td className="px-3 py-1.5 font-medium">{info.analyte_name ?? code}</td>
                  <td className="px-3 py-1.5 text-right font-semibold tabular-nums">
                    {String(info.value ?? "—")}
                  </td>
                  <td className="px-3 py-1.5 text-muted-foreground">{info.unit ?? "—"}</td>
                  <td className="px-3 py-1.5 text-muted-foreground tabular-nums">{ref}</td>
                  <td className="px-3 py-1.5">
                    {isCrit ? (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold text-red-700">
                        {flag.replaceAll("_", " ").toUpperCase()}
                      </span>
                    ) : isAbn ? (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                        {flag === "abnormal_low" ? "LOW" : "HIGH"}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Normal</span>
                    )}
                    {info.delta_warning && info.delta_pct != null ? (
                      <span className="ml-1.5 text-[10px] font-semibold text-amber-700">
                        Δ {info.delta_pct > 0 ? `+${info.delta_pct}%` : `${info.delta_pct}%`}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="mt-3">
      <ResultRowsTable rows={plainResultRows(data)} />
    </div>
  );
}
