"use client";

/**
 * Control room, Doctors and staff tab: attendance against the duty roster and
 * each doctor's workload.
 *
 * "Present" means the doctor recorded some clinical work that day: there is no
 * punch-in register, and the page says so rather than implying one.
 */
import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { formatDateTime } from "@/lib/api";
import { formatDateRange } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

import type { MonitorDoctor } from "../api";
import { C, Loading, Panel, Stat, StatGrid, shortDay, whole } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import { formatShiftList } from "../formatters";

type SortKey = "name" | "attendance" | "patients" | "wait";

function percentTone(value: number | null): string {
  if (value === null) return "";
  if (value < 60) return "text-red-700";
  if (value < 80) return "text-amber-700";
  return "text-emerald-700";
}

export function DoctorsTab() {
  const { locale, t } = useLocale();
  const { operations, facilityName } = useControlRoom();
  const [sort, setSort] = useState<SortKey>("attendance");
  const ops = operations.data;

  const daily = useMemo(
    () => (ops?.attendance_daily ?? []).map((d) => ({ ...d, label: shortDay(d.day) })),
    [ops],
  );
  const doctors = useMemo(() => {
    const list = [...(ops?.doctors ?? [])];
    const by: Record<SortKey, (a: MonitorDoctor, b: MonitorDoctor) => number> = {
      name: (a, b) => a.name.localeCompare(b.name),
      attendance: (a, b) => (a.attendance_percent ?? 101) - (b.attendance_percent ?? 101) || a.name.localeCompare(b.name),
      patients: (a, b) => b.patients_seen - a.patients_seen,
      wait: (a, b) => (b.median_wait_minutes ?? -1) - (a.median_wait_minutes ?? -1),
    };
    return list.sort(by[sort]);
  }, [ops, sort]);
  const workload = useMemo(
    () =>
      [...(ops?.doctors ?? [])]
        .sort((a, b) => b.patients_seen - a.patients_seen)
        .map((d) => ({ name: d.name, seen: d.patients_seen, per_day: d.patients_per_day })),
    [ops],
  );

  if (!ops) return <Loading error={operations.error} loading={t("common.loading")} />;
  const today = ops.today;

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        {formatDateRange(ops.start, ops.end, locale)} · {t("monitor.ops.presentMeans")}
      </p>
      <StatGrid columns={6}>
        <Stat label={t("monitor.ops.onDutyToday")} value={today.doctors_on_duty} />
        <Stat
          label={t("monitor.ops.presentToday")}
          value={`${today.doctors_present}/${today.doctors_on_duty}`}
          tone={today.doctors_not_seen ? "text-amber-700" : "text-emerald-700"}
        />
        <Stat
          label={t("monitor.ops.notSeenToday")}
          value={today.doctors_not_seen}
          tone={today.doctors_not_seen ? "text-red-700" : undefined}
        />
        <Stat
          label={t("monitor.ops.attendance")}
          value={today.attendance_percent === null ? "—" : `${today.attendance_percent}%`}
          tone={percentTone(today.attendance_percent)}
          hint={t("monitor.ops.overWindow")}
        />
        <Stat label={t("monitor.ops.doctorsListed")} value={today.doctors_listed} />
        <Stat label={t("monitor.ops.staffOnRoster")} value={today.staff_on_roster} hint={t("monitor.ops.staffHint")} />
      </StatGrid>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title={t("monitor.ops.attTrendTitle")} note={t("monitor.ops.attTrendNote")} wide>
          <ResponsiveContainer>
            <ComposedChart maxBarSize={40} data={daily} margin={{ top: 8, right: 16, bottom: 0, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={24} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="present" stackId="d" name={t("monitor.ops.present")} fill={C.green} />
              <Bar dataKey="absent" stackId="d" name={t("monitor.ops.absent")} fill={C.red} />
              <Line type="monotone" dataKey="extra" name={t("monitor.ops.extra")} stroke={C.blue} dot={false} strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.ops.workloadTitle")} note={t("monitor.ops.workloadNote")} wide tall>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={workload} layout="vertical" margin={{ top: 8, right: 16, bottom: 0, left: 24 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
              <YAxis type="category" dataKey="name" width={150} tick={{ fontSize: 11 }} />
              <Tooltip />
              <Bar dataKey="seen" name={t("monitor.ops.patientsSeen")} fill={C.blue} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{t("monitor.ops.tableTitle")}</h2>
          <label htmlFor="monitor-doctors-sort" className="inline-flex items-center gap-2 font-sans text-sm">
            <span className="text-muted-foreground">{t("monitor.ops.sortBy")}</span>
            <select
              id="monitor-doctors-sort"
              name="sort"
              value={sort}
              onChange={(event) => setSort(event.target.value as SortKey)}
              className="h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm"
            >
              <option value="attendance">{t("monitor.ops.sortAttendance")}</option>
              <option value="patients">{t("monitor.ops.sortPatients")}</option>
              <option value="wait">{t("monitor.ops.sortWait")}</option>
              <option value="name">{t("monitor.ops.sortName")}</option>
            </select>
          </label>
        </div>
        <div className="overflow-x-auto rounded border border-border">
          <table className="w-full min-w-[46rem] table-fixed text-sm">
            <colgroup>
              {["20%", "13%", "12%", "7%", "6.5%", "6.5%", "7%", "8.5%", "7%", "5.5%", "7%"].map((width, index) => (
                <col key={index} style={{ width }} />
              ))}
            </colgroup>
            <thead className="bg-muted/40 text-left align-bottom text-[11px] leading-tight text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("monitor.ops.doctor")}</th>
                <th className="px-2 py-2">{t("monitor.ops.department")}</th>
                <th className="px-2 py-2">{t("monitor.ops.today")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.rostered")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.present")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.absent")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.extra")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.attendance")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.patientsSeen")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.perDay")}</th>
                <th className="px-1.5 py-2 text-right">{t("monitor.ops.medianWait")}</th>
              </tr>
            </thead>
            <tbody>
              {doctors.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-3 py-6 text-center text-muted-foreground">
                    {t("monitor.ops.noDoctors")}
                  </td>
                </tr>
              ) : (
                doctors.map((d) => (
                  <tr key={d.user_id} className="border-t border-border align-top">
                    <td className="break-words px-3 py-2">
                      <p className="font-medium">{d.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {[d.designation, d.facility ? facilityName(null, d.facility) : null].filter(Boolean).join(" · ")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {d.last_active
                          ? t("monitor.ops.lastActiveAt", { time: formatDateTime(d.last_active, "Asia/Kolkata", locale) })
                          : t("monitor.ops.lastActiveNone")}
                      </p>
                    </td>
                    <td className="break-words px-2 py-2">{d.department ?? "—"}</td>
                    <td className="px-2 py-2">
                      {d.on_duty_today ? (
                        <span
                          className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${d.present_today ? "border-emerald-300 bg-emerald-100 text-emerald-800" : "border-amber-300 bg-amber-100 text-amber-900"}`}
                        >
                          {d.present_today ? t("monitor.ops.badgePresent") : t("monitor.ops.badgeNotSeen")}
                          {d.shift_today ? ` · ${formatShiftList(d.shift_today, t)}` : ""}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {d.present_today ? t("monitor.ops.badgeExtra") : t("monitor.ops.badgeOff")}
                        </span>
                      )}
                    </td>
                    <td className="px-1.5 py-2 text-right tabular-nums">{d.rostered_days}</td>
                    <td className="px-1.5 py-2 text-right tabular-nums">{d.present_days}</td>
                    <td className={`px-1.5 py-2 text-right tabular-nums ${d.absent_days ? "text-red-700" : ""}`}>{d.absent_days}</td>
                    <td className="px-1.5 py-2 text-right tabular-nums">{d.extra_days}</td>
                    <td className={`px-1.5 py-2 text-right font-semibold tabular-nums ${percentTone(d.attendance_percent)}`}>
                      {d.attendance_percent === null ? "—" : `${d.attendance_percent}%`}
                    </td>
                    <td className="px-1.5 py-2 text-right tabular-nums">{whole.format(d.patients_seen)}</td>
                    <td className="px-1.5 py-2 text-right tabular-nums">{d.patients_per_day ?? "—"}</td>
                    <td className="px-1.5 py-2 text-right tabular-nums">
                      {d.median_wait_minutes === null ? "—" : `${Math.round(d.median_wait_minutes)} ${t("monitor.ops.min")}`}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
