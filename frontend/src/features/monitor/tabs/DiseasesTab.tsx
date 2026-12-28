"use client";

/**
 * Control room, Diseases tab: what patients are being treated for over the
 * window, and this week against last week by district. Counts under the
 * small-cell threshold are withheld, never shown as zero.
 */
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatDateRange } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

import { C, Loading, Panel } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import { DiseaseTrends } from "../DiseaseTrends";

export function DiseasesTab() {
  const { locale, t } = useLocale();
  const { analytics, district, facilityId } = useControlRoom();
  const an = analytics.data;

  return (
    <div className="space-y-4">
      {!an ? (
        <Loading error={analytics.error} loading={t("common.loading")} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">{formatDateRange(an.start, an.end, locale)}</p>
          <Panel title={t("monitor.an.dxTitle")} note={t("monitor.an.dxNote")} tall>
            <ResponsiveContainer>
              <BarChart
                data={an.top_diagnoses.map((d) => ({ ...d, label: d.title ? `${d.icd_code} ${d.title}` : d.icd_code }))}
                layout="vertical"
                margin={{ top: 8, right: 16, bottom: 0, left: 8 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
                <YAxis type="category" dataKey="label" width={220} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Bar dataKey="patients" name={t("monitor.an.patients")} fill={C.green} />
              </BarChart>
            </ResponsiveContainer>
          </Panel>
          {an.top_diagnoses.some((d) => d.patients === null) ? (
            <p className="text-xs text-muted-foreground">{t("monitor.smallCell", { n: an.small_cell_below })}</p>
          ) : null}
        </>
      )}
      <DiseaseTrends district={district} facilitySelected={Boolean(facilityId)} />
    </div>
  );
}
