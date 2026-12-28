"use client";

/**
 * Control room, Diagnostics tab: pathology and imaging ordered in the window,
 * in-house or sent out and to whom, what is still pending, turnaround, and
 * each facility side by side.
 */
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatDateRange } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";

import { C, Loading, Panel, Stat, StatGrid, shortDay, whole } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import { formatMonitorError } from "../formatters";
import { getMonitorDiagnostics, type MonitorDiagnostics } from "../recordsApi";

const MODALITY: Record<string, MessageKey> = {
  xray: "diagnostics.modality.xray", usg: "diagnostics.modality.usg", ct: "diagnostics.modality.ct",
  mri: "diagnostics.modality.mri", mammo: "diagnostics.modality.mammo",
};

export function DiagnosticsTab() {
  const { locale, t } = useLocale();
  const { district, facilityId, days, refreshKey, facilityName } = useControlRoom();
  const [data, setData] = useState<MonitorDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hours = (v: number | null | undefined): string => (v == null ? "—" : t("monitor.unitHours", { n: v }));

  // Another filter starts from nothing; a refresh keeps the figures on screen.
  useEffect(() => {
    setData(null);
    setError(null);
  }, [district, facilityId, days]);

  useEffect(() => {
    let current = true;
    getMonitorDiagnostics(district, days, facilityId)
      .then((out) => { if (current) { setData(out); setError(null); } })
      .catch((reason) => current && setError(formatMonitorError(reason, t("monitor.dx.errLoad"), t)));
    return () => { current = false; };
  }, [district, facilityId, days, refreshKey, t]);

  if (!data) return <Loading error={error} loading={t("common.loading")} />;
  const tt = data.totals;
  const modalities = Object.entries(data.by_modality).map(([m, n]) => ({ name: MODALITY[m] ? t(MODALITY[m]) : m, n }));
  const partners = Object.entries(data.by_partner).map(([name, n]) => ({ name, n }));

  return (
    <div className="space-y-4">
      {error ? <p className="text-sm text-danger" role="alert">{error}</p> : null}
      <p className="text-xs text-muted-foreground">{formatDateRange(data.start, data.end, locale)}</p>
      <StatGrid>
        <Stat label={t("diagnostics.pathology")} value={whole.format(tt.pathology)} />
        <Stat label={t("diagnostics.radiology")} value={whole.format(tt.imaging)} />
        <Stat label={t("diagnostics.inHouse")} value={whole.format(tt.in_house)} />
        <Stat label={t("diagnostics.outsourced")} value={whole.format(tt.outsourced)} />
        <Stat
          label={t("diagnostics.pending")}
          value={whole.format(tt.pending)}
          hint={t("monitor.dx.pendingHint")}
          tone={tt.pending ? "text-amber-700" : undefined}
        />
        <Stat label={t("monitor.dx.labTat")} value={hours(data.turnaround.lab_in_house_median_hours)} hint={`${t("diagnostics.outsourced")}: ${hours(data.turnaround.lab_outsourced_median_hours)}`} />
        <Stat label={t("monitor.dx.imagingTat")} value={hours(data.turnaround.imaging_in_house_median_hours)} hint={`${t("diagnostics.outsourced")}: ${hours(data.turnaround.imaging_outsourced_median_hours)}`} />
      </StatGrid>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title={t("monitor.dx.daily")} wide>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={data.daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="day" tickFormatter={shortDay} tick={{ fontSize: 11 }} minTickGap={24} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip labelFormatter={(v) => shortDay(String(v))} />
              <Legend />
              <Bar dataKey="pathology" stackId="a" name={t("diagnostics.pathology")} fill={C.blue} />
              <Bar dataKey="imaging" stackId="a" name={t("diagnostics.radiology")} fill={C.green} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
        <Panel title={t("monitor.dx.byModality")}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={modalities} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="name" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="n" name={t("diagnostics.total")} fill={C.green} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
        <Panel title={t("monitor.dx.byPartner")} note={t("monitor.dx.byPartnerNote")}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={partners} layout="vertical" margin={{ top: 8, right: 16, bottom: 0, left: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis type="category" dataKey="name" tick={{ fontSize: 11 }} width={170} />
              <Tooltip />
              <Bar dataKey="n" name={t("diagnostics.outsourced")} fill={C.orange} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.dx.topTests")}</h3>
          <table className="mt-2 min-w-full text-sm">
            <tbody>
              {data.top_tests.map((row) => (
                <tr key={`${row.category}${row.name}`} className="border-b border-border">
                  <td className="py-1">{row.name}</td>
                  <td className="py-1 text-xs text-muted-foreground">{row.category === "pathology" ? t("diagnostics.pathology") : t("diagnostics.radiology")}</td>
                  <td className="py-1 text-right tabular-nums">{whole.format(row.count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="overflow-x-auto rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.dx.byFacility")}</h3>
          <table className="mt-2 min-w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="py-1 text-left">{t("monitor.rec.facility")}</th>
                <th className="py-1 text-right">{t("diagnostics.pathology")}</th>
                <th className="py-1 text-right">{t("diagnostics.radiology")}</th>
                <th className="py-1 text-right">{t("diagnostics.outsourced")}</th>
                <th className="py-1 text-right">{t("diagnostics.pending")}</th>
              </tr>
            </thead>
            <tbody>
              {data.facilities.map((f) => (
                <tr key={f.facility_id} className="border-b border-border">
                  <td className="py-1">{facilityName(f.facility_id, f.name)}</td>
                  <td className="py-1 text-right tabular-nums">{whole.format(f.pathology)}</td>
                  <td className="py-1 text-right tabular-nums">{whole.format(f.imaging)}</td>
                  <td className="py-1 text-right tabular-nums">{whole.format(f.outsourced)}</td>
                  <td className="py-1 text-right tabular-nums">{whole.format(f.pending)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </div>
  );
}
