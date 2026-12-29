"use client";

/**
 * Control room, Patients tab: flow, beds, who the patients are, and how long
 * they wait. Aggregates only; age/sex cells under the small-cell threshold
 * arrive as null and are drawn as nothing with a note, never as 0.
 */
import { useMemo } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { formatDateRange } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

import type { MchKey, MonitorBoard } from "../api";
import { C, Loading, Panel, Stat, StatGrid, rolling, shortDay, whole } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import { formatStayBucket, formatWaitBucket } from "../formatters";
import { MaternalCare } from "../MaternalCare";

function minutes(value: number | null, unit: string): string {
  return value === null ? "—" : `${Math.round(value)} ${unit}`;
}

export function PatientsTab() {
  const { locale, t } = useLocale();
  const { analytics, operations, board, facilityId, facilityName } = useControlRoom();
  const an = analytics.data;
  const ops = operations.data;

  const maternalBoard: MonitorBoard | null = useMemo(() => {
    if (!board.data) return null;
    if (!facilityId) return board.data;
    const rows = board.data.facilities.filter((f) => f.facility_id === facilityId);
    const keys: MchKey[] = ["active_pregnancies", "high_risk", "anc_visits_today", "deliveries_today"];
    const mchTotals: Partial<Record<MchKey, number>> = {};
    for (const k of keys) {
      mchTotals[k] = rows.reduce((sum, r) => sum + (r.mch?.[k] ?? 0), 0);
    }
    return {
      ...board.data,
      facilities: rows,
      totals: {
        ...board.data.totals,
        mch: mchTotals,
      },
    };
  }, [board.data, facilityId]);

  const daily = useMemo(() => {
    if (!an) return [];
    const admAvg = rolling(an.daily.map((d) => d.admissions));
    const waits = new Map((ops?.attendance_daily ?? []).map((d) => [d.day, d]));
    const waitAvg = rolling(an.daily.map((d) => waits.get(d.day)?.median_wait_minutes ?? null));
    return an.daily.map((d, i) => ({
      ...d,
      label: shortDay(d.day),
      adm_avg: admAvg[i],
      median_wait: waits.get(d.day)?.median_wait_minutes ?? null,
      p90_wait: waits.get(d.day)?.p90_wait_minutes ?? null,
      wait_avg: waitAvg[i],
    }));
  }, [an, ops]);

  if (!an) return <Loading error={analytics.error} loading={t("common.loading")} />;
  const timing = ops?.timings;
  const min = t("monitor.ops.min");
  const withheld = an.age_sex.some((r) => r.male === null || r.female === null || r.other === null);
  const waitDistribution = (timing?.wait_distribution ?? []).map((row) => ({
    ...row,
    label: formatWaitBucket(row.bucket, t),
  }));
  const stayDistribution = (timing?.stay_distribution ?? []).map((row) => ({
    ...row,
    label: formatStayBucket(row.bucket, t),
  }));
  const departments = an.departments.map((row) => ({
    ...row,
    department: row.department.toLowerCase() === "unassigned" ? t("common.unassigned") : row.department,
  }));

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">{formatDateRange(an.start, an.end, locale)}</p>
      <StatGrid>
        <Stat label={t("monitor.an.admissions")} value={whole.format(an.totals.admissions)} />
        <Stat label={t("monitor.an.discharges")} value={whole.format(an.totals.discharges)} />
        <Stat label={t("monitor.an.opdVisits")} value={whole.format(an.totals.opd_visits)} />
        <Stat label={t("monitor.an.patientsSeen")} value={whole.format(an.totals.patients_seen)} />
        <Stat
          label={t("monitor.an.avgStay")}
          value={an.totals.average_stay_days === null ? "—" : t("monitor.an.daysValue", { n: an.totals.average_stay_days })}
        />
        <Stat
          label={t("monitor.an.occupancy")}
          value={an.totals.beds_total ? `${Math.round((100 * an.totals.admitted_now) / an.totals.beds_total)}%` : "—"}
          hint={`${an.totals.admitted_now}/${an.totals.beds_total}`}
        />
        {/* "Registered today, not yet seen" is about waiting, so it sits with
            the wait figures, not under consultation length (QA Dec 2026). */}
        <Stat
          label={t("monitor.ops.medianWait")}
          value={timing ? minutes(timing.median_wait_minutes, min) : "…"}
          hint={
            timing
              ? [
                  timing.p90_wait_minutes != null ? t("monitor.ops.p90Hint", { n: Math.round(timing.p90_wait_minutes) }) : null,
                  t("monitor.ops.waitingNow", { n: timing.still_waiting_today }),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : undefined
          }
        />
        <Stat
          label={t("monitor.ops.consultTime")}
          value={timing ? minutes(timing.median_consult_minutes, min) : "…"}
        />
      </StatGrid>
      {operations.error ? (
        <p className="text-sm text-danger" role="alert">
          {operations.error}
        </p>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title={t("monitor.an.flowTitle")} note={t("monitor.an.flowNote")} wide>
          <ResponsiveContainer>
            <ComposedChart maxBarSize={40} data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={24} />
              <YAxis yAxisId="ipd" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis yAxisId="opd" orientation="right" tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar yAxisId="ipd" dataKey="admissions" name={t("monitor.an.admissions")} fill={C.blue} />
              <Bar yAxisId="ipd" dataKey="discharges" name={t("monitor.an.discharges")} fill={C.orange} />
              <Line yAxisId="opd" type="monotone" dataKey="opd_visits" name={t("monitor.an.opdVisits")} stroke={C.sky} dot={false} strokeWidth={1.5} />
            </ComposedChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.ops.waitTrendTitle")} note={t("monitor.ops.waitTrendNote")} wide>
          <ResponsiveContainer>
            <LineChart data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={24} />
              <YAxis tick={{ fontSize: 11 }} unit={` ${min}`} width={64} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Line type="monotone" dataKey="median_wait" name={t("monitor.ops.medianWait")} stroke={C.blue} dot={false} strokeOpacity={0.4} connectNulls />
              <Line type="monotone" dataKey="wait_avg" name={t("monitor.ops.waitAvg")} stroke={C.blue} dot={false} strokeWidth={2.5} connectNulls />
              <Line type="monotone" dataKey="p90_wait" name={t("monitor.ops.p90Wait")} stroke={C.red} dot={false} strokeDasharray="4 3" connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.ops.byHourTitle")} note={t("monitor.ops.byHourNote")}>
          <ResponsiveContainer>
            <ComposedChart maxBarSize={40} data={timing?.by_hour ?? []} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} />
              <YAxis yAxisId="n" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis yAxisId="w" orientation="right" tick={{ fontSize: 11 }} unit={` ${min}`} width={64} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar yAxisId="n" dataKey="arrivals" name={t("monitor.ops.arrivals")} fill={C.sky} />
              <Line yAxisId="w" type="monotone" dataKey="median_wait_minutes" name={t("monitor.ops.medianWait")} stroke={C.red} strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.ops.waitDistTitle")} note={t("monitor.ops.waitDistNote")}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={waitDistribution} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" interval={0} angle={-20} textAnchor="end" height={54} tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="visits" name={t("monitor.ops.visits")} fill={C.orange} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.an.censusTitle")} note={t("monitor.an.censusNote")}>
          <ResponsiveContainer>
            <ComposedChart maxBarSize={40} data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={24} />
              <YAxis yAxisId="n" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis yAxisId="pct" orientation="right" domain={[0, 100]} unit="%" tick={{ fontSize: 11 }} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Area yAxisId="n" type="stepAfter" dataKey="census" name={t("monitor.an.census")} stroke={C.purple} fill={C.purple} fillOpacity={0.15} />
              <Line yAxisId="pct" type="monotone" dataKey="occupancy_percent" name={t("monitor.an.occupancy")} stroke={C.red} dot={false} strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.ops.stayTitle")} note={timing?.median_stay_days != null ? t("monitor.ops.stayNote", { n: timing.median_stay_days }) : undefined}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={stayDistribution} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" interval={0} angle={-20} textAnchor="end" height={54} tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="discharges" name={t("monitor.an.discharges")} fill={C.purple} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.an.admTrendTitle")} note={t("monitor.an.admTrendNote")}>
          <ResponsiveContainer>
            <LineChart data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={24} />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Line type="monotone" dataKey="admissions" name={t("monitor.an.admissions")} stroke={C.blue} dot={false} strokeOpacity={0.35} />
              <Line type="monotone" dataKey="adm_avg" name={t("monitor.an.admAvg")} stroke={C.blue} dot={false} strokeWidth={2.5} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.an.wardsTitle")} note={t("monitor.an.wardsNote")}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={an.wards} layout="vertical" margin={{ top: 8, right: 16, bottom: 0, left: 24 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis type="category" dataKey="ward" width={130} tick={{ fontSize: 11 }} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="occupied" name={t("monitor.an.occupied")} fill={C.red} />
              <Bar dataKey="beds" name={t("monitor.an.beds")} fill={C.grey} fillOpacity={0.4} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel
          title={t("monitor.an.ageTitle")}
          footnote={withheld ? t("monitor.smallCell", { n: an.small_cell_below }) : undefined}
        >
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={an.age_sex} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="band" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="male" name={t("monitor.an.male")} stackId="s" fill={C.blue} />
              <Bar dataKey="female" name={t("monitor.an.female")} stackId="s" fill={C.purple} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.an.deptTitle")} height={Math.max(256, departments.length * 40 + 72)}>
          <ResponsiveContainer>
            {/* Names run along the side: slanted under the bars they overlapped and were cut (QA Dec 2026). */}
            <BarChart maxBarSize={40} data={departments} layout="vertical" margin={{ top: 8, right: 16, bottom: 0, left: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis type="category" dataKey="department" width={150} tick={{ fontSize: 11 }} interval={0} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="opd" name={t("monitor.an.opd")} fill={C.sky} />
              <Bar dataKey="ipd" name={t("monitor.an.ipd")} fill={C.blue} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      {an.facilities.length > 0 ? (
        <div className="overflow-x-auto rounded border border-border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("monitor.colFacility")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.an.admissions")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.an.discharges")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.an.avgStay")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.an.opdVisits")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.an.occupancy")}</th>
              </tr>
            </thead>
            <tbody>
              {an.facilities.map((f) => (
                <tr key={f.facility_id} className="border-t border-border">
                  <td className="px-3 py-2 font-medium">{facilityName(f.facility_id, f.name)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{whole.format(f.admissions)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{whole.format(f.discharges)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {f.average_stay_days === null ? "—" : t("monitor.an.daysValue", { n: f.average_stay_days })}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{whole.format(f.opd_visits)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {f.occupancy_percent === null ? "—" : `${f.occupancy_percent}% (${f.admitted_now}/${f.beds_total})`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {maternalBoard ? <MaternalCare board={maternalBoard} /> : null}
    </div>
  );
}
