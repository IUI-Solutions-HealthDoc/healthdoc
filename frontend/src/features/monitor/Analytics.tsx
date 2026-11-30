"use client";

/**
 * Charts under the control-room board: how the area has been doing over the
 * chosen window, where the board shows only the moment.
 *
 * Aggregates only. Diagnosis and age/sex counts under the server's small-cell
 * threshold arrive as null and are drawn as nothing with a note, never as 0:
 * withheld and none are different answers.
 */
import { useEffect, useMemo, useState } from "react";
import {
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
  Area,
} from "recharts";

import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import { getMonitorAnalytics, type MonitorAnalytics } from "./api";

const WINDOWS = [30, 90, 180] as const;

// Colour-blind-safe set (Okabe–Ito), so series stay apart for every reader.
const C = {
  blue: "#0072B2",
  orange: "#E69F00",
  green: "#009E73",
  red: "#D55E00",
  purple: "#CC79A7",
  sky: "#56B4E9",
  grey: "#6B7280",
};

const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const whole = new Intl.NumberFormat("en-IN");

function shortDay(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

/** A trailing 7-day mean, so weekday swings do not hide the direction of travel. */
function rolling(values: number[], size = 7): (number | null)[] {
  return values.map((_, i) => {
    if (i < size - 1) return null;
    const slice = values.slice(i - size + 1, i + 1);
    return Math.round((slice.reduce((a, b) => a + b, 0) / size) * 10) / 10;
  });
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Panel({ title, note, children, wide }: { title: string; note?: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <section className={`rounded-lg border border-border p-3 ${wide ? "lg:col-span-2" : ""}`}>
      <h3 className="text-sm font-semibold">{title}</h3>
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      <div className="mt-2 h-64 w-full">{children}</div>
    </section>
  );
}

export function Analytics({ district }: { district: string | null }) {
  const { t } = useLocale();
  const [days, setDays] = useState<number>(90);
  const [data, setData] = useState<MonitorAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    getMonitorAnalytics(district, days)
      .then((loaded) => {
        if (!current) return;
        setData(loaded);
        setError(null);
      })
      .catch((reason) => current && setError(reason instanceof ApiError ? reason.message : t("monitor.an.errLoad")));
    return () => {
      current = false;
    };
  }, [district, days, t]);

  const daily = useMemo(() => {
    if (!data) return [];
    const opdAvg = rolling(data.daily.map((d) => d.opd_visits));
    const admAvg = rolling(data.daily.map((d) => d.admissions));
    return data.daily.map((d, i) => ({ ...d, label: shortDay(d.day), opd_avg: opdAvg[i], adm_avg: admAvg[i] }));
  }, [data]);

  const withheld = data
    ? data.top_diagnoses.some((d) => d.patients === null) ||
      data.age_sex.some((r) => r.male === null || r.female === null || r.other === null)
    : false;

  return (
    <section className="space-y-3" aria-labelledby="monitor-analytics">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 id="monitor-analytics" className="text-lg font-semibold">
            {t("monitor.an.title")}
          </h2>
          {data ? (
            <p className="text-xs text-muted-foreground">{t("monitor.an.window", { start: data.start, end: data.end })}</p>
          ) : null}
        </div>
        <div className="flex gap-1" role="group" aria-label={t("monitor.an.windowLabel")}>
          {WINDOWS.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setDays(n)}
              aria-pressed={days === n}
              className={`rounded-md border px-3 py-1 text-sm ${days === n ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}
            >
              {t("monitor.an.days", { n })}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {!data && !error ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}

      {data ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-8">
            <Stat label={t("monitor.an.admissions")} value={whole.format(data.totals.admissions)} />
            <Stat label={t("monitor.an.discharges")} value={whole.format(data.totals.discharges)} />
            <Stat label={t("monitor.an.opdVisits")} value={whole.format(data.totals.opd_visits)} />
            <Stat label={t("monitor.an.patientsSeen")} value={whole.format(data.totals.patients_seen)} />
            <Stat
              label={t("monitor.an.avgStay")}
              value={data.totals.average_stay_days === null ? "—" : t("monitor.an.daysValue", { n: data.totals.average_stay_days })}
            />
            <Stat
              label={t("monitor.an.occupancy")}
              value={data.totals.beds_total ? `${Math.round((100 * data.totals.admitted_now) / data.totals.beds_total)}%` : "—"}
              hint={`${data.totals.admitted_now}/${data.totals.beds_total}`}
            />
            <Stat label={t("monitor.an.stockValue")} value={rupees.format(data.pharmacy.stock_value)} hint={t("monitor.an.items", { n: data.pharmacy.items })} />
            <Stat
              label={t("monitor.an.stockShort")}
              value={whole.format(data.pharmacy.below_reorder)}
              hint={t("monitor.an.outOfStock", { n: data.pharmacy.out_of_stock })}
            />
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <Panel title={t("monitor.an.flowTitle")} note={t("monitor.an.flowNote")} wide>
              <ResponsiveContainer>
                <ComposedChart data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={24} />
                  <YAxis yAxisId="ipd" tick={{ fontSize: 11 }} allowDecimals={false} />
                  <YAxis yAxisId="opd" orientation="right" tick={{ fontSize: 11 }} allowDecimals={false} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Bar yAxisId="ipd" dataKey="admissions" name={t("monitor.an.admissions")} fill={C.blue} />
                  <Bar yAxisId="ipd" dataKey="discharges" name={t("monitor.an.discharges")} fill={C.orange} />
                  <Line yAxisId="opd" type="monotone" dataKey="opd_visits" name={t("monitor.an.opdVisits")} stroke={C.sky} dot={false} strokeWidth={1} />
                  <Line yAxisId="opd" type="monotone" dataKey="opd_avg" name={t("monitor.an.opdAvg")} stroke={C.green} dot={false} strokeWidth={2.5} connectNulls />
                </ComposedChart>
              </ResponsiveContainer>
            </Panel>

            <Panel title={t("monitor.an.censusTitle")} note={t("monitor.an.censusNote")}>
              <ResponsiveContainer>
                <ComposedChart data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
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
                <BarChart data={data.wards} layout="vertical" margin={{ top: 8, right: 16, bottom: 0, left: 24 }}>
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

            <Panel title={t("monitor.an.dxTitle")} note={t("monitor.an.dxNote")}>
              <ResponsiveContainer>
                <BarChart
                  data={data.top_diagnoses.map((d) => ({ ...d, label: d.icd_code, name: d.title ?? d.icd_code }))}
                  layout="vertical"
                  margin={{ top: 8, right: 16, bottom: 0, left: 8 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
                  <YAxis type="category" dataKey="label" width={56} tick={{ fontSize: 11 }} />
                  <Tooltip labelFormatter={(_, payload) => (payload?.[0]?.payload as { name?: string })?.name ?? ""} />
                  <Bar dataKey="patients" name={t("monitor.an.patients")} fill={C.green} />
                </BarChart>
              </ResponsiveContainer>
            </Panel>

            <Panel title={t("monitor.an.ageTitle")}>
              <ResponsiveContainer>
                <BarChart data={data.age_sex} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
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

            <Panel title={t("monitor.an.deptTitle")}>
              <ResponsiveContainer>
                <BarChart data={data.departments} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis dataKey="department" tick={{ fontSize: 10 }} interval={0} angle={-20} textAnchor="end" height={56} />
                  <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Bar dataKey="opd" name={t("monitor.an.opd")} fill={C.sky} />
                  <Bar dataKey="ipd" name={t("monitor.an.ipd")} fill={C.blue} />
                </BarChart>
              </ResponsiveContainer>
            </Panel>

            <Panel title={t("monitor.an.stockFormTitle")}>
              <ResponsiveContainer>
                <BarChart data={data.pharmacy.by_form} margin={{ top: 8, right: 16, bottom: 0, left: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis dataKey="form" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} tickFormatter={(v: number) => `₹${Math.round(v / 1000)}k`} />
                  <Tooltip formatter={(v: number) => rupees.format(v)} />
                  <Bar dataKey="value" name={t("monitor.an.stockValue")} fill={C.orange} />
                </BarChart>
              </ResponsiveContainer>
            </Panel>

            <Panel title={t("monitor.an.expiryTitle")} note={t("monitor.an.expiryNote")}>
              <ResponsiveContainer>
                <BarChart data={data.pharmacy.expiry} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis dataKey="bucket" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                  <Tooltip />
                  <Bar dataKey="batches" name={t("monitor.an.batches")} fill={C.red} />
                </BarChart>
              </ResponsiveContainer>
            </Panel>
          </div>

          {data.facilities.length > 0 ? (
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
                  {data.facilities.map((f) => (
                    <tr key={f.facility_id} className="border-t border-border">
                      <td className="px-3 py-2 font-medium">{f.name}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{whole.format(f.admissions)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{whole.format(f.discharges)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{f.average_stay_days ?? "—"}</td>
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

          {withheld ? <p className="text-xs text-muted-foreground">{t("monitor.smallCell", { n: data.small_cell_below })}</p> : null}
        </>
      ) : null}
    </section>
  );
}
