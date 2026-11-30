"use client";

/**
 * Control room, Overview tab: the live board (reads 15-minute captures, never
 * the hospitals' clinical tables), each facility's public pharmacy QR, and the
 * headline figures and patient flow for the chosen window. The deeper views are
 * the other tabs; see ControlRoomShell.
 */
import { useMemo, useState } from "react";
import QRCode from "react-qr-code";
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import type { MonitorFacilityRow, MonitorStatus } from "./api";
import { C, Loading, Panel, Stat, StatGrid, compactRupees, rolling, rupees, shortDay, whole } from "./charts";
import { useControlRoom } from "./ControlRoomContext";
import { DigitalAdoption } from "./DigitalAdoption";
import { FacilityDetail } from "./FacilityDetail";

const STATUS_STYLE: Record<MonitorStatus, string> = {
  red: "bg-red-100 text-red-800 border-red-300",
  amber: "bg-amber-100 text-amber-900 border-amber-300",
  green: "bg-emerald-100 text-emerald-800 border-emerald-300",
  grey: "bg-slate-100 text-slate-600 border-slate-300",
};

const STATUS_ORDER: Record<MonitorStatus, number> = { red: 0, amber: 1, grey: 2, green: 3 };

const STATUS_LABEL = {
  red: "monitor.status.red",
  amber: "monitor.status.amber",
  green: "monitor.status.green",
  grey: "monitor.status.grey",
} as const satisfies Record<MonitorStatus, string>;

function n(value: number | null): string {
  return value === null ? "—" : String(value);
}

/** The public stock page for a facility, on this deployment's own address. */
export function stockUrl(facilityId: string): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/pharmacy-stock/${facilityId}`;
}

export function ControlRoom() {
  const { t } = useLocale();
  const { board, analytics } = useControlRoom();
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const rows = useMemo(() => {
    const all = board.data?.facilities ?? [];
    const shown = onlyProblems ? all.filter((row) => row.status !== "green") : all;
    return [...shown].sort(
      (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name),
    );
  }, [board.data, onlyProblems]);

  const daily = useMemo(() => {
    const data = analytics.data;
    if (!data) return [];
    const opdAvg = rolling(data.daily.map((d) => d.opd_visits));
    return data.daily.map((d, i) => ({ ...d, label: shortDay(d.day), opd_avg: opdAvg[i] }));
  }, [analytics.data]);

  if (!board.data) return null;
  const data = board.data;
  const totals = data.totals;
  const an = analytics.data;

  return (
    <div className="space-y-5">
      <section className="space-y-3" aria-labelledby="monitor-now">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="monitor-now" className="text-lg font-semibold">
            {t("monitor.nowTitle")}
          </h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={onlyProblems} onChange={(event) => setOnlyProblems(event.target.checked)} />
            {t("monitor.onlyProblems")}
          </label>
        </div>
        <StatGrid>
          <Stat label={t("monitor.facilities")} value={`${totals.reporting}/${totals.facilities}`} />
          <Stat label={t("monitor.red")} value={totals.red} tone="text-red-700" />
          <Stat label={t("monitor.amber")} value={totals.amber} tone="text-amber-700" />
          <Stat label={t("monitor.notReporting")} value={totals.grey} tone="text-slate-600" />
          <Stat label={t("monitor.opdToday")} value={totals.opd_today} />
          <Stat label={t("monitor.emergencyNow")} value={totals.emergency_open} />
          <Stat
            label={t("monitor.admittedBeds")}
            value={`${totals.admitted_now}/${totals.beds_total}`}
            hint={totals.beds_total ? `${Math.round((100 * totals.admitted_now) / totals.beds_total)}%` : undefined}
          />
          <Stat label={t("monitor.stockShort")} value={totals.stock_below_reorder} />
          <Stat label={t("monitor.machinesDown")} value={totals.equipment_down} />
        </StatGrid>

        <div className="overflow-x-auto rounded border border-border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("monitor.colStatus")}</th>
                <th className="px-3 py-2">{t("monitor.colFacility")}</th>
                <th className="px-3 py-2">{t("monitor.colStockQr")}</th>
                <th className="px-3 py-2">{t("monitor.district")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.opdToday")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.colWaiting")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.emergencyNow")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.colBeds")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.colLab")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.stockShort")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.colExpiring")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.colStaff")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.machinesDown")}</th>
                <th className="px-3 py-2">{t("monitor.colLastReport")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={14} className="px-3 py-6 text-center text-muted-foreground">
                    {onlyProblems ? t("monitor.noProblems") : t("monitor.noFacilities")}
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <FacilityRow key={row.facility_id} row={row} onOpen={() => setSelected(row.facility_id)} />
                ))
              )}
            </tbody>
          </table>
        </div>
        {selected ? <FacilityDetail facilityId={selected} onClose={() => setSelected(null)} /> : null}
      </section>

      <section className="space-y-3" aria-labelledby="monitor-window">
        <div>
          <h2 id="monitor-window" className="text-lg font-semibold">
            {t("monitor.an.title")}
          </h2>
          {an ? <p className="text-xs text-muted-foreground">{t("monitor.an.window", { start: an.start, end: an.end })}</p> : null}
        </div>
        {!an ? (
          <Loading error={analytics.error} loading={t("common.loading")} />
        ) : (
          <>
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
              <Stat
                label={t("monitor.an.stockValue")}
                value={compactRupees(an.pharmacy.stock_value)}
                title={rupees.format(an.pharmacy.stock_value)}
                hint={t("monitor.an.items", { n: an.pharmacy.items })}
              />
              <Stat
                label={t("monitor.an.stockShort")}
                value={whole.format(an.pharmacy.below_reorder)}
                hint={t("monitor.an.outOfStock", { n: an.pharmacy.out_of_stock })}
              />
            </StatGrid>
            <Panel title={t("monitor.an.flowTitle")} note={t("monitor.an.flowNote")} tall>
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
          </>
        )}
      </section>

      <DigitalAdoption board={data} />

      <p className="text-xs text-muted-foreground">
        {t("monitor.thresholds", {
          bedAmber: data.thresholds.bed_amber_percent,
          bedRed: data.thresholds.bed_red_percent,
          stockRed: data.thresholds.stock_red_items,
          minutes: data.thresholds.not_reporting_after_minutes,
        })}
      </p>
    </div>
  );
}

function StockQr({ row }: { row: MonitorFacilityRow }) {
  const { t } = useLocale();
  if (!row.publish_pharmacy_stock) {
    return <span className="text-xs text-muted-foreground">{t("monitor.qrOff")}</span>;
  }
  const url = stockUrl(row.facility_id);
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex flex-col items-center gap-1 rounded border border-border bg-white p-1 text-[10px] text-black hover:border-primary"
      title={t("monitor.qrOpen", { name: row.name })}
      aria-label={t("monitor.qrOpen", { name: row.name })}
    >
      <QRCode value={url} size={64} />
      <span>{t("monitor.qrScan")}</span>
    </a>
  );
}

function FacilityRow({ row, onOpen }: { row: MonitorFacilityRow; onOpen: () => void }) {
  const { t } = useLocale();
  const beds =
    row.beds_total === null
      ? "—"
      : `${row.admitted_now}/${row.beds_total}${row.bed_occupancy_percent === null ? "" : ` (${row.bed_occupancy_percent}%)`}`;
  return (
    <tr className="border-t border-border align-top">
      <td className="px-3 py-2">
        <span className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[row.status]}`}>
          {t(STATUS_LABEL[row.status])}
        </span>
        {row.reasons.length ? <p className="mt-1 max-w-48 text-xs text-muted-foreground">{row.reasons.join("; ")}</p> : null}
      </td>
      <td className="px-3 py-2">
        <button type="button" onClick={onOpen} className="text-left font-medium underline-offset-2 hover:underline">
          {row.name}
        </button>
        <p className="text-xs text-muted-foreground">{[row.code, row.facility_type].filter(Boolean).join(" · ")}</p>
      </td>
      <td className="px-3 py-2">
        <StockQr row={row} />
      </td>
      <td className="px-3 py-2">{row.district ?? "—"}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.opd_today)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.queue_waiting)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.emergency_open)}</td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{beds}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.lab_pending)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.stock_below_reorder)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.batches_expiring_30d)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{n(row.staff_rostered_today)}</td>
      <td className={`px-3 py-2 text-right tabular-nums ${row.critical_equipment_down ? "font-semibold text-red-700" : ""}`}>
        {n(row.equipment_down)}
      </td>
      <td className="px-3 py-2 text-xs text-muted-foreground">
        {row.captured_at ? formatDateTime(row.captured_at) : t("monitor.never")}
      </td>
    </tr>
  );
}
