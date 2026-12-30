"use client";

/**
 * What lies behind one hospital's status: beds by ward, the medicines below
 * reorder level and the batches about to expire. Read from the same capture
 * as the board, so the numbers here always add up to the row the officer
 * clicked. Quantities are decimal strings and are shown as sent.
 */
import { useEffect, useRef, useState } from "react";

import { formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { medicineWithStrength } from "@/lib/medicine-name";
import { useLocale } from "@/lib/i18n";
import { districtName } from "@/lib/places";

import { ActivityTrail } from "./ActivityTrail";
import { getMonitorFacility, type MonitorFacilityDetail } from "./api";
import { useControlRoom } from "./ControlRoomContext";
import {
  formatEquipmentStatus,
  formatMonitorError,
  formatShiftList,
  formatStockQuantity,
} from "./formatters";
import { ShortStockControls, useShortStock } from "./ShortStock";

type ShortItem = MonitorFacilityDetail["stock_short"][number];

const NO_ITEMS: ShortItem[] = [];
const readShort = (item: ShortItem) => ({
  name: medicineWithStrength(item.item, item.strength),
  out: Number(item.available) <= 0,
});

export function FacilityDetail({ facilityId, onClose }: { facilityId: string; onClose: () => void }) {
  const { locale, localizeField, t } = useLocale();
  const { refreshKey } = useControlRoom();
  const [detail, setDetail] = useState<MonitorFacilityDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const short = useShortStock(detail?.stock_short ?? NO_ITEMS, readShort);

  useEffect(() => {
    sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [facilityId]);

  // Another hospital starts from nothing; a refresh keeps the figures on screen.
  useEffect(() => {
    setDetail(null);
    setError(null);
  }, [facilityId]);

  useEffect(() => {
    let current = true;
    getMonitorFacility(facilityId)
      .then((loaded) => {
        if (!current) return;
        setDetail(loaded);
        setError(null);
      })
      .catch((reason) => current && setError(formatMonitorError(reason, t("monitor.errLoadFacility"), t)));
    return () => {
      current = false;
    };
  }, [facilityId, refreshKey, t]);

  return (
    <section ref={sectionRef} className="space-y-4 rounded border border-border bg-card p-4 shadow-xs" aria-live="polite">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{detail ? localizeField(detail.facility.name, detail.facility.name_hi) : t("common.loading")}</h2>
          {detail ? (
            <p className="text-sm text-muted-foreground">
              {[detail.facility.district ? districtName(detail.facility.district, locale) : null, detail.facility.code].filter(Boolean).join(" · ")}
              {detail.facility.captured_at
                ? ` · ${t("monitor.updated")} ${formatDateTime(detail.facility.captured_at, "Asia/Kolkata", locale)}`
                : ""}
            </p>
          ) : null}
        </div>
        <button type="button" onClick={onClose} className="text-sm underline">
          {t("common.close")}
        </button>
      </div>
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {detail && detail.facility.status === "grey" ? <p className="text-sm text-muted-foreground">{t("monitor.detailNotReporting")}</p> : null}
      {detail && detail.facility.status !== "grey" ? (
        <div className="space-y-4">
        <div>
          <h3 className="mb-2 text-sm font-medium">{t("monitor.machinesNotWorking")}</h3>
          {detail.equipment.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {detail.equipment_total === 0 ? t("monitor.noMachinesRegistered") : t("monitor.allMachinesWorking")}
            </p>
          ) : (
            <ul className="space-y-1 text-sm">
              {detail.equipment.map((machine, index) => (
                <li key={`${machine.name}-${index}`} className="flex flex-wrap justify-between gap-2 border-t border-border py-1">
                  <span>
                    <span className={machine.critical ? "font-semibold text-red-700" : ""}>{machine.name}</span>
                    {machine.location ? <span className="text-xs text-muted-foreground"> · {machine.location}</span> : null}
                    {machine.reason ? <span className="block text-xs text-muted-foreground">{machine.reason}</span> : null}
                  </span>
                  <span className="text-xs">
                    {formatEquipmentStatus(machine.status, t)} · {t("monitor.since")} {formatDateTime(machine.since, "Asia/Kolkata", locale)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t("monitor.staffToday")}</h3>
          {detail.staff.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("monitor.noStaff")}</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1">{t("monitor.staffName")}</th>
                  <th className="py-1">{t("monitor.department")}</th>
                  <th className="py-1">{t("monitor.shift")}</th>
                  <th className="py-1">{t("monitor.activity")}</th>
                  <th className="py-1 text-right">{t("monitor.colWaiting")}</th>
                </tr>
              </thead>
              <tbody>
                {detail.staff.map((person) => (
                  <tr key={`${person.name}-${person.department ?? ""}`} className="border-t border-border">
                    <td className="py-1">
                      {person.name}
                      {person.designation ? <span className="block text-xs text-muted-foreground">{person.designation}</span> : null}
                    </td>
                    <td className="py-1">{person.department ?? "—"}</td>
                    <td className="py-1">{formatShiftList(person.shift, t)}</td>
                    <td className={`py-1 ${!person.active_today && person.waiting > 0 ? "font-medium text-amber-800" : ""}`}>
                      {person.active_today ? t("monitor.activeToday") : t("monitor.noActivityYet")}
                    </td>
                    <td className="py-1 text-right tabular-nums">{person.waiting}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="grid gap-4 lg:grid-cols-3">
          <div>
            <h3 className="mb-2 text-sm font-medium">{t("monitor.wards")}</h3>
            {detail.wards.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("monitor.noWards")}</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="py-1">{t("monitor.ward")}</th>
                    <th className="py-1 pl-2 text-right">{t("monitor.free")}</th>
                    <th className="py-1 pl-2 text-right">{t("monitor.occupied")}</th>
                    <th className="py-1 pl-2 text-right">{t("monitor.maintenance")}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.wards.map((ward) => (
                    <tr key={`${ward.ward}-${ward.department ?? ""}`} className="border-t border-border">
                      <td className="py-1">
                        {ward.ward}
                        {ward.department ? <span className="block text-xs text-muted-foreground">{ward.department}</span> : null}
                      </td>
                      <td className={`py-1 text-right tabular-nums ${ward.free === 0 ? "font-semibold text-red-700" : ""}`}>
                        {ward.free}/{ward.beds}
                        {ward.cleaning > 0 ? (
                          <span className="block text-xs font-normal text-muted-foreground">
                            {t("monitor.beingCleaned", { count: ward.cleaning })}
                          </span>
                        ) : null}
                      </td>
                      <td className="py-1 text-right tabular-nums">{ward.occupied}</td>
                      <td className="py-1 text-right tabular-nums">{ward.maintenance}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div>
            <h3 className="mb-2 text-sm font-medium">{t("monitor.stockShortList")}</h3>
            {detail.stock_short.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("monitor.noStockShort")}</p>
            ) : (
              <div className="space-y-2">
                <ShortStockControls
                  id="monitor-facility-short"
                  query={short.query}
                  setQuery={short.setQuery}
                  filter={short.filter}
                  setFilter={short.setFilter}
                  shown={short.shown.length}
                  total={detail.stock_short.length}
                />
                {short.shown.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("monitor.ph.noneMatch")}</p>
                ) : null}
                <ul className="max-h-72 space-y-1 overflow-y-auto text-sm">
                  {short.shown.map((item) => (
                    <li key={`${item.item}-${item.strength ?? ""}`} className="flex justify-between gap-2 border-t border-border py-1">
                      <span>
                        {medicineWithStrength(item.item, item.strength)}
                      </span>
                      <span className="tabular-nums text-red-700">
                        {formatStockQuantity(item.available)} / {formatStockQuantity(item.reorder_level)}
                      </span>
                    </li>
                  ))}
                </ul>
                {detail.stock_short.length >= detail.list_limit ? (
                  <p className="text-xs text-muted-foreground">{t("monitor.listLimit", { limit: detail.list_limit })}</p>
                ) : null}
              </div>
            )}
          </div>
          <div>
            <h3 className="mb-2 text-sm font-medium">{t("monitor.expiringList")}</h3>
            {detail.expiring.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("monitor.noExpiring")}</p>
            ) : (
              <>
                <ul className="max-h-72 space-y-1 overflow-y-auto text-sm">
                  {detail.expiring.map((batch) => (
                    <li key={`${batch.item}-${batch.batch}`} className="flex justify-between gap-2 border-t border-border py-1">
                      <span>
                        {batch.item} <span className="text-xs text-muted-foreground">{batch.batch}</span>
                      </span>
                      <span className="tabular-nums">
                        {formatDate(batch.expiry, locale)} · {formatStockQuantity(batch.quantity)}
                      </span>
                    </li>
                  ))}
                </ul>
                {detail.expiring.length >= detail.list_limit ? (
                  <p className="mt-2 text-xs text-muted-foreground">{t("monitor.listLimit", { limit: detail.list_limit })}</p>
                ) : null}
              </>
            )}
          </div>
        </div>
        </div>
      ) : null}
      {detail ? <ActivityTrail facilityId={facilityId} /> : null}
    </section>
  );
}
