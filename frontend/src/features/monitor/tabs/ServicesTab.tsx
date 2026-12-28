"use client";

/**
 * Control room, Wards and services tab: one facility's beds by ward (occupancy
 * from admissions), cleaning in progress, kitchen, laundry, equipment and
 * today's duty roster. A position now, so the time window does not apply.
 */
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import { Loading, Stat, StatGrid, whole } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import {
  formatDietType,
  formatEquipmentCategory,
  formatEquipmentStatus,
  formatHousekeepingTask,
  formatLaundryStatus,
  formatMonitorError,
  formatServiceStatus,
  formatWaitDuration,
} from "../formatters";
import { getMonitorServices, type MonitorServices } from "../recordsApi";

const EQUIPMENT_TONE: Record<string, string> = {
  working: "bg-emerald-100 text-emerald-800",
  down: "bg-red-100 text-red-800",
  maintenance: "bg-amber-100 text-amber-900",
};

export function ServicesTab() {
  const { locale, t } = useLocale();
  const { board, district, facilityId: sharedFacilityId, setFacilityId: setSharedFacilityId, refreshKey, facilityName } = useControlRoom();
  const searchParams = useSearchParams();
  const queryFacilityId = searchParams?.get("facility_id") ?? "";

  const availableFacilities = useMemo(
    () => (board.data?.facilities ?? []).map((f) => ({ id: f.facility_id, name: facilityName(f.facility_id, f.name) })),
    [board.data, facilityName],
  );

  const [selectedFacilityId, setSelectedFacilityId] = useState("");
  const [data, setData] = useState<MonitorServices | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveFacilityId = useMemo(() => {
    if (availableFacilities.length === 0) return "";
    if (selectedFacilityId && availableFacilities.some((f) => f.id === selectedFacilityId)) {
      return selectedFacilityId;
    }
    if (queryFacilityId && availableFacilities.some((f) => f.id === queryFacilityId)) {
      return queryFacilityId;
    }
    if (sharedFacilityId && availableFacilities.some((f) => f.id === sharedFacilityId)) {
      return sharedFacilityId;
    }
    return availableFacilities[0].id;
  }, [availableFacilities, selectedFacilityId, queryFacilityId, sharedFacilityId]);

  useEffect(() => {
    if (effectiveFacilityId && effectiveFacilityId !== selectedFacilityId) {
      setSelectedFacilityId(effectiveFacilityId);
    }
  }, [effectiveFacilityId, selectedFacilityId]);

  // Another hospital starts from nothing; a refresh keeps the figures on screen.
  useEffect(() => {
    setData(null);
    setError(null);
  }, [effectiveFacilityId, district]);

  useEffect(() => {
    if (!effectiveFacilityId) return;
    let current = true;
    getMonitorServices(effectiveFacilityId, district)
      .then((out) => {
        if (current) {
          setData(out);
          setError(null);
        }
      })
      .catch((reason) => current && setError(formatMonitorError(reason, t("monitor.svc.errLoad"), t)));
    return () => {
      current = false;
    };
  }, [effectiveFacilityId, district, refreshKey, t]);

  const facilityOptions = availableFacilities.length > 0 ? availableFacilities : (data?.facilities ?? []);

  const facilityHeader =
    facilityOptions.length > 0 ? (
      <label htmlFor="monitor-services-facility" className="inline-flex items-center gap-2 font-sans text-sm">
        <span className="text-muted-foreground">{t("monitor.rec.facility")}</span>
        <select
          id="monitor-services-facility"
          name="facility_id"
          value={effectiveFacilityId}
          onChange={(e) => {
            setSelectedFacilityId(e.target.value);
            setSharedFacilityId(e.target.value || null);
          }}
          className="h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm"
        >
          {facilityOptions.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </label>
    ) : null;

  if (availableFacilities.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("monitor.noFacilities")}</p>;
  }

  if (!data) {
    return (
      <div className="space-y-4">
        {facilityHeader}
        <Loading error={error} loading={t("common.loading")} />
      </div>
    );
  }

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
  const hasAfternoon = data.roster_today.some((r) => r.shift === "afternoon");
  const shiftOrder = hasAfternoon ? (["morning", "afternoon", "evening", "night"] as const) : (["morning", "evening", "night"] as const);
  const byShift = shiftOrder.map((shift) => ({
    shift,
    rows: data.roster_today.filter((r) => r.shift === shift),
  }));

  return (
    <div className="space-y-4">
      {facilityHeader}
      {error ? <p className="text-sm text-danger" role="alert">{error}</p> : null}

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
          {data.wards.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">{t("monitor.svc.noWards")}</p>
          ) : (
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
          )}
        </section>

        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.cleaningNow")}</h3>
          {data.housekeeping.open.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">{t("monitor.svc.nothingOpen")}</p> : (
            <ul className="mt-2 space-y-1 text-sm">
              {data.housekeeping.open.map((task, i) => (
                <li key={i}>
                  {task.ward}{task.bed ? ` · ${task.bed}` : ""} — {formatHousekeepingTask(task.task, t)}
                  <span className="ml-1 text-xs text-muted-foreground">
                    ({formatServiceStatus(task.status, t)}{task.assigned_to ? `, ${task.assigned_to}` : ""}
                    {task.waiting_minutes != null ? `, ${formatWaitDuration(task.waiting_minutes, t)}` : ""})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.kitchen")}</h3>
          <p className="mt-2 text-sm">
            {Object.entries(data.kitchen.active_diets).map(([diet, n]) => `${formatDietType(diet, t)}: ${n}`).join(" · ") || "—"}
          </p>
          <h3 className="mt-3 text-sm font-semibold">{t("monitor.svc.laundry")}</h3>
          <p className="mt-1 text-sm">
            {Object.entries(data.laundry_last_7_days).map(([status, n]) => `${formatLaundryStatus(status, t)}: ${n}`).join(" · ") || "—"}
          </p>
        </section>

        <section className="rounded-lg border border-border p-3">
          <h3 className="text-sm font-semibold">{t("monitor.svc.roster")}</h3>
          <div className={`mt-2 grid gap-2 text-sm ${hasAfternoon ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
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
          {data.equipment.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">{t("monitor.svc.noEquipment")}</p>
          ) : (
            <table className="mt-2 min-w-full text-sm">
              <tbody>
                {data.equipment.map((e) => (
                  <tr key={`${e.asset_tag}${e.name}`} className="border-b border-border">
                    <td className="py-1">{e.name}{e.is_critical ? " *" : ""}</td>
                    <td className="py-1 text-xs text-muted-foreground">{formatEquipmentCategory(e.category, t)} · {e.location ?? "—"}</td>
                    <td className="py-1"><span className={`rounded px-1.5 py-0.5 text-xs ${EQUIPMENT_TONE[e.status] ?? ""}`}>{formatEquipmentStatus(e.status, t)}</span></td>
                    <td className="py-1 text-xs text-muted-foreground">{e.status !== "working" ? `${formatDateTime(e.status_since, "Asia/Kolkata", locale)}${e.reason ? ` · ${e.reason}` : ""}` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
