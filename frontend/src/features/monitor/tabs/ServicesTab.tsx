"use client";

/**
 * Control room, Wards and services tab: one facility's beds by ward (occupancy
 * from admissions), cleaning in progress, kitchen, laundry, equipment and
 * today's duty roster. A position now, so the time window does not apply.
 */
import { useEffect, useState } from "react";

import { ApiError, formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import { Loading, Stat, StatGrid, whole } from "../charts";
import { getMonitorServices, type MonitorServices } from "../recordsApi";

const EQUIPMENT_TONE: Record<string, string> = {
  working: "bg-emerald-100 text-emerald-800",
  down: "bg-red-100 text-red-800",
  maintenance: "bg-amber-100 text-amber-900",
};

export function ServicesTab() {
  const { t } = useLocale();
  const [facilityId, setFacilityId] = useState("");
  const [data, setData] = useState<MonitorServices | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setData(null);
    getMonitorServices(facilityId || undefined)
      .then((out) => { if (current) { setData(out); setError(null); } })
      .catch((reason) => current && setError(reason instanceof ApiError ? reason.message : t("monitor.svc.errLoad")));
    return () => { current = false; };
  }, [facilityId, t]);

  if (!data) return <Loading error={error} loading={t("common.loading")} />;
  const beds = data.wards.reduce(
    (acc, w) => {
      const usable = w.usable ?? Math.max(0, w.total - w.maintenance);
      return {
        total: acc.total + w.total,
        usable: acc.usable + usable,
        occupied: acc.occupied + w.occupied,
        cleaning: acc.cleaning + w.cleaning,
        maintenance: acc.maintenance + w.maintenance,
      };
    },
    { total: 0, usable: 0, occupied: 0, cleaning: 0, maintenance: 0 },
  );
  const mealsToday = Object.values(data.kitchen.meals_today).reduce(
    (acc, m) => ({ served: acc.served + (m.served ?? 0), refused: acc.refused + (m.refused ?? 0), not_served: acc.not_served + (m.not_served ?? 0) }),
    { served: 0, refused: 0, not_served: 0 },
  );
  const down = data.equipment.filter((e) => e.status !== "working").length;
  const distinctStaffOnDuty = new Set(
    data.roster_today.filter((r) => r.on_duty).map((r) => r.staff),
  ).size;
  const byShift = ["morning", "evening", "night"].map((shift) => ({
    shift, rows: data.roster_today.filter((r) => r.shift === shift),
  }));

  return (
    <div className="space-y-4">
      {data.facilities.length > 1 ? (
        <label className="text-sm">
          <span className="mr-2 text-muted-foreground">{t("monitor.rec.facility")}</span>
          <select value={facilityId || data.facility_id} onChange={(e) => setFacilityId(e.target.value)}
            className="rounded-md border border-border px-2 py-1.5">
            {data.facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </label>
      ) : <p className="text-sm font-medium">{data.facility_name}</p>}

      <StatGrid>
        <Stat
          label={t("monitor.svc.bedsOccupied")}
          value={`${beds.occupied}/${beds.usable}`}
          hint={beds.maintenance > 0 ? t("monitor.svc.bedsTotalHint", { total: beds.total }) : undefined}
        />
        <Stat label={t("monitor.svc.bedsCleaning")} value={whole.format(beds.cleaning)} tone={beds.cleaning ? "text-amber-700" : undefined} />
        <Stat label={t("monitor.svc.bedsOut")} value={whole.format(beds.maintenance)} />
        <Stat label={t("monitor.svc.cleaningOpen")} value={whole.format(data.housekeeping.open.length)} hint={t("monitor.svc.doneToday", { n: data.housekeeping.done_today })} />
        <Stat label={t("monitor.svc.mealsServed")} value={whole.format(mealsToday.served)} hint={t("monitor.svc.mealsRefused", { r: mealsToday.refused, n: mealsToday.not_served })} />
        <Stat label={t("monitor.svc.machinesDown")} value={whole.format(down)} tone={down ? "text-red-700" : undefined} />
        <Stat label={t("monitor.svc.onRoster")} value={whole.format(distinctStaffOnDuty)} />
      </StatGrid>

      <div className="grid gap-3 lg:grid-cols-2">
        <section className="overflow-x-auto rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.wards")}</h3>
          <table className="mt-2 min-w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="py-1 text-left">{t("monitor.ward")}</th>
                <th className="py-1 text-right">{t("monitor.svc.occupied")}</th>
                <th className="py-1 text-right">{t("monitor.svc.vacant")}</th>
                <th className="py-1 text-right">{t("monitor.svc.cleaning")}</th>
                <th className="py-1 text-right">{t("monitor.svc.outOfService")}</th>
              </tr>
            </thead>
            <tbody>
              {data.wards.map((w) => {
                const usable = w.usable ?? Math.max(0, w.total - w.maintenance);
                return (
                <tr key={w.ward} className="border-b border-border">
                  <td className="py-1">{w.ward}</td>
                  <td className="py-1 text-right tabular-nums">{w.occupied}/{usable}</td>
                  <td className="py-1 text-right tabular-nums">{w.vacant}</td>
                  <td className="py-1 text-right tabular-nums">{w.cleaning}</td>
                  <td className="py-1 text-right tabular-nums">{w.maintenance}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </section>

        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.cleaningNow")}</h3>
          {data.housekeeping.open.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">{t("monitor.svc.nothingOpen")}</p> : (
            <ul className="mt-2 space-y-1 text-sm">
              {data.housekeeping.open.map((task, i) => (
                <li key={i}>
                  {task.ward}{task.bed ? ` · ${task.bed}` : ""} — {task.task.replaceAll("_", " ")}
                  <span className="ml-1 text-xs text-muted-foreground">
                    ({task.status.replaceAll("_", " ")}{task.assigned_to ? `, ${task.assigned_to}` : ""}
                    {task.waiting_minutes != null ? `, ${Math.round(task.waiting_minutes)} min` : ""})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.kitchen")}</h3>
          <p className="mt-2 text-sm">
            {Object.entries(data.kitchen.active_diets).map(([diet, n]) => `${diet.replaceAll("_", " ")}: ${n}`).join(" · ") || "—"}
          </p>
          <h3 className="mt-3 text-sm font-semibold">{t("monitor.svc.laundry")}</h3>
          <p className="mt-1 text-sm">
            {Object.entries(data.laundry_last_7_days).map(([status, n]) => `${status}: ${n}`).join(" · ") || "—"}
          </p>
        </section>

        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.roster")}</h3>
          <div className="mt-2 grid gap-2 sm:grid-cols-3 text-sm">
            {byShift.map(({ shift, rows }) => (
              <div key={shift}>
                <p className="text-xs font-semibold uppercase text-muted-foreground">{t(`roster.shift.${shift}` as "roster.shift.morning")}</p>
                <ul>
                  {rows.map((r, i) => (
                    <li key={i} className={r.on_duty ? "" : "text-muted-foreground line-through"}>
                      {r.staff} <span className="text-xs text-muted-foreground">· {r.department}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>

        <section className="overflow-x-auto rounded-lg border border-border p-3 lg:col-span-2">
          <h3 className="text-sm font-semibold">{t("monitor.svc.equipment")}</h3>
          <table className="mt-2 min-w-full text-sm">
            <tbody>
              {data.equipment.map((e) => (
                <tr key={`${e.asset_tag}${e.name}`} className="border-b border-border">
                  <td className="py-1">{e.name}{e.is_critical ? " *" : ""}</td>
                  <td className="py-1 text-xs text-muted-foreground">{e.category.replaceAll("_", " ")} · {e.location ?? "—"}</td>
                  <td className="py-1"><span className={`rounded px-1.5 py-0.5 text-xs ${EQUIPMENT_TONE[e.status] ?? ""}`}>{e.status}</span></td>
                  <td className="py-1 text-xs text-muted-foreground">{e.status !== "working" ? `${formatDateTime(e.status_since)} · ${e.reason ?? ""}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </div>
  );
}
