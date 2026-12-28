"use client";

/**
 * Diagnoses this week against last week, by district. Counts below the
 * server's small-cell threshold arrive as "<5" and are shown exactly so: a
 * rare diagnosis in one block must not point at a person. Refreshes with the
 * board's district filter.
 */
import { useEffect, useState } from "react";

import { formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { districtName } from "@/lib/places";

import { getMonitorTrends, type MonitorTrends } from "./api";
import { useControlRoom } from "./ControlRoomContext";
import { formatMonitorError } from "./formatters";

export function DiseaseTrends({ district, facilitySelected = false }: { district: string | null; facilitySelected?: boolean }) {
  const { locale, t } = useLocale();
  const { refreshKey } = useControlRoom();
  const [data, setData] = useState<MonitorTrends | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    getMonitorTrends(district)
      .then((loaded) => {
        if (!current) return;
        setData(loaded);
        setError(null);
      })
      .catch((reason) => current && setError(formatMonitorError(reason, t("monitor.errLoadTrends"), t)));
    return () => {
      current = false;
    };
  }, [district, refreshKey, t]);

  return (
    <section className="space-y-2">
      <h2 className="text-lg font-semibold">{t("monitor.trendsTitle")}</h2>
      {facilitySelected ? (
        <p className="text-xs text-muted-foreground">{t("monitor.trendsDistrictNote")}</p>
      ) : null}
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {data ? (
        <>
          <p className="text-xs text-muted-foreground">
            {t("monitor.trendsWeek", { date: formatDate(data.week_ending, locale) })} ·{" "}
            {t("monitor.trendsSpikeCaption", {
              ratio: data.spike_ratio ?? 2,
              min: data.spike_min ?? 10,
            })}
          </p>
          {data.trends.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("monitor.noTrends")}</p>
          ) : (
            <div className="max-h-96 overflow-auto rounded border border-border">
              <table className="min-w-full text-sm">
                <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">{t("monitor.district")}</th>
                    <th className="px-3 py-2">{t("monitor.diagnosis")}</th>
                    <th className="px-3 py-2 text-right">{t("monitor.thisWeek")}</th>
                    <th className="px-3 py-2 text-right">{t("monitor.lastWeek")}</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {data.trends.map((row) => (
                    <tr key={`${row.district ?? ""}-${row.icd_version}-${row.icd_code}`} className="border-t border-border">
                      <td className="px-3 py-2">{row.district ? districtName(row.district, locale) : "—"}</td>
                      <td className="px-3 py-2">
                        <span className="font-mono text-xs">{row.icd_code}</span> {row.title ?? ""}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{row.this_week}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{row.last_week}</td>
                      <td className="px-3 py-2">
                        {row.spike ? (
                          <span className="rounded border border-red-300 bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">
                            {t("monitor.spike")}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-muted-foreground">{t("monitor.smallCell", { n: data.small_cell_below })}</p>
        </>
      ) : null}
    </section>
  );
}
