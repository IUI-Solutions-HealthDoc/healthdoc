"use client";

/**
 * Control room, Overview: the live board (reads 15-minute captures, never the
 * hospitals' clinical tables), the headline figures and patient flow for a
 * chosen period, and today's digital adoption. One section at a time, because
 * together they made a page several screens long. The deeper views are the
 * other pages in the sidebar; see ControlRoomShell.
 */
import { useMemo, useState } from "react";
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatDateRange } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";

import type { MonitorBoard } from "./api";
import { C, Loading, Panel, Stat, StatGrid, WindowPicker, compactRupees, rolling, rupees, shortDay, whole } from "./charts";
import { WINDOWS, useControlRoom } from "./ControlRoomContext";
import { DigitalAdoption } from "./DigitalAdoption";
import { FacilityDetail } from "./FacilityDetail";
import { HospitalTable } from "./HospitalTable";

type View = "now" | "trends" | "adoption";

const VIEWS: { id: View; label: MessageKey }[] = [
  { id: "now", label: "monitor.nowTitle" },
  { id: "trends", label: "monitor.an.title" },
  { id: "adoption", label: "monitor.adoptionTitle" },
];

export function ControlRoom() {
  const { t } = useLocale();
  const { board } = useControlRoom();
  const [view, setView] = useState<View>("now");

  if (!board.data) return null;
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label={t("monitor.viewsLabel")} className="flex flex-wrap gap-x-1 border-b border-border">
        {VIEWS.map(({ id, label }) => (
          <button
            key={id}
            id={`monitor-view-${id}`}
            type="button"
            role="tab"
            aria-selected={view === id}
            aria-controls="monitor-view"
            onClick={() => setView(id)}
            className={`-mb-px border-b-2 px-3 py-2 text-base ${view === id ? "border-primary font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <div id="monitor-view" role="tabpanel" aria-labelledby={`monitor-view-${view}`}>
        {view === "now" ? <RightNow board={board.data} /> : null}
        {view === "trends" ? <Trends /> : null}
        {view === "adoption" ? <DigitalAdoption board={board.data} /> : null}
      </div>
    </div>
  );
}

function RightNow({ board }: { board: MonitorBoard }) {
  const { t } = useLocale();
  const [selected, setSelected] = useState<string | null>(null);
  const { totals, thresholds } = board;
  return (
    <div className="space-y-3">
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

      <HospitalTable board={board} selected={selected} onOpen={setSelected} />
      {selected ? <FacilityDetail facilityId={selected} onClose={() => setSelected(null)} /> : null}

      <p className="text-xs text-muted-foreground">
        {t("monitor.thresholds", {
          bedAmber: thresholds.bed_amber_percent,
          bedRed: thresholds.bed_red_percent,
          stockRed: thresholds.stock_red_items,
          minutes: thresholds.not_reporting_after_minutes,
        })}
      </p>
    </div>
  );
}

function Trends() {
  const { locale, t } = useLocale();
  const { analytics, days, setDays } = useControlRoom();
  const an = analytics.data;
  const daily = useMemo(() => {
    if (!an) return [];
    const opdAvg = rolling(an.daily.map((d) => d.opd_visits));
    return an.daily.map((d, i) => ({ ...d, label: shortDay(d.day), opd_avg: opdAvg[i] }));
  }, [an]);

  return (
    <div className="space-y-3">
      <WindowPicker windows={WINDOWS} days={days} onChange={setDays} label={t("monitor.period")} />
      {!an ? (
        <Loading error={analytics.error} loading={t("common.loading")} />
      ) : (
        <>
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
            <Stat
              label={t("monitor.an.stockValue")}
              value={compactRupees(an.pharmacy.stock_value, { lakh: t("monitor.unitLakh"), crore: t("monitor.unitCrore") })}
              title={rupees.format(an.pharmacy.stock_value)}
              hint={t("monitor.an.items", { n: an.pharmacy.items })}
            />
            <Stat
              label={t("monitor.an.stockShortTotal")}
              value={whole.format(an.pharmacy.short_total ?? an.pharmacy.below_reorder + an.pharmacy.out_of_stock)}
              hint={t("monitor.an.stockShortBreakdown", { low: an.pharmacy.below_reorder, out: an.pharmacy.out_of_stock })}
            />
          </StatGrid>
          <Panel title={t("monitor.an.flowTitle")} note={t("monitor.an.flowNote")} tall>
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
                <Line yAxisId="opd" type="monotone" dataKey="opd_visits" name={t("monitor.an.opdVisits")} stroke={C.sky} dot={false} strokeWidth={1} />
                <Line yAxisId="opd" type="monotone" dataKey="opd_avg" name={t("monitor.an.opdAvg")} stroke={C.green} dot={false} strokeWidth={2.5} connectNulls />
              </ComposedChart>
            </ResponsiveContainer>
          </Panel>
        </>
      )}
    </div>
  );
}
