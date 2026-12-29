"use client";

import { useState } from "react";

import { formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { FluidEntry } from "@/features/nurse/types";

const TYPE: Record<FluidEntry["entry_type"], MessageKey> = {
  intake_oral: "nurse.msg.oralIntake",
  intake_iv: "nurse.msg.ivIntake",
  output_urine: "nurse.msg.urineOutput",
  output_drain: "nurse.msg.drainOutput",
  output_other: "nurse.msg.otherOutput",
};
const SHORT_LIST = 10;

/**
 * Every fluid entry behind the totals, newest first. The screen showed only
 * the sums, so a wrong entry could not be found (bug sheet, 29 Dec 2026).
 */
export default function IntakeOutput({ entries }: { entries: FluidEntry[] }) {
  const { t, locale } = useLocale();
  const [showAll, setShowAll] = useState(false);

  if (entries.length === 0) {
    return <p className="surface-card p-4 text-sm text-muted-foreground">{t("nurse.fluid.none")}</p>;
  }
  const shown = showAll ? entries : entries.slice(0, SHORT_LIST);

  return (
    <div className="surface-card overflow-hidden">
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <caption className="sr-only">{t("nurse.fluid.caption")}</caption>
          <thead className="bg-muted text-left">
            <tr>
              <th className="px-4 py-2.5 font-semibold">{t("common.ui.time")}</th>
              <th className="px-4 py-2.5 font-semibold">{t("nurse.fluid.type")}</th>
              <th className="px-4 py-2.5 text-right font-semibold">{t("nurse.ui.volumeMl")}</th>
              <th className="px-4 py-2.5 font-semibold">{t("mch.notes")}</th>
              <th className="px-4 py-2.5 font-semibold">{t("nurse.fluid.recordedBy")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry) => {
              const intake = entry.entry_type.startsWith("intake_");
              return (
                <tr key={entry.id} className="border-t border-border align-top">
                  <td className="px-4 py-2.5" suppressHydrationWarning>{formatDateTime(entry.recorded_at, undefined, locale)}</td>
                  <td className="px-4 py-2.5">
                    <span className={`rounded-full px-2 py-1 text-xs font-medium ${intake ? "bg-info-muted text-info" : "bg-warning-muted text-warning"}`}>
                      {t(TYPE[entry.entry_type])}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right font-medium tabular-nums">{intake ? "+" : "−"}{entry.volume_ml}</td>
                  <td className="break-words px-4 py-2.5 text-muted-foreground">{entry.notes || "—"}</td>
                  <td className="px-4 py-2.5 text-muted-foreground">{entry.created_by_name ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {entries.length > SHORT_LIST ? (
        <button type="button" className="px-4 py-3 text-sm underline" onClick={() => setShowAll((all) => !all)}>
          {showAll ? t("nurse.fluid.showLatest", { count: SHORT_LIST }) : t("nurse.fluid.showAll", { count: entries.length })}
        </button>
      ) : null}
    </div>
  );
}
