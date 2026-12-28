"use client";

/**
 * Control room, Pharmacy tab: stock value, what is short or out, what expires
 * soon, and each facility's public stock QR. Stock is a position now, so this
 * tab ignores the time window.
 */
import QRCode from "react-qr-code";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { useLocale } from "@/lib/i18n";

import { C, Loading, Panel, Stat, StatGrid, compactRupees, rupees, whole } from "../charts";
import type { MonitorAnalytics } from "../api";
import { useControlRoom } from "../ControlRoomContext";
import { formatDosageForm, formatExpiryBucket } from "../formatters";
import { stockUrl } from "../HospitalTable";
import { ShortStockControls, useShortStock } from "../ShortStock";

type ShortItem = NonNullable<MonitorAnalytics["pharmacy"]["short_items"]>[number];

const NO_ITEMS: ShortItem[] = [];
const readShort = (item: ShortItem) => ({ name: item.name, out: item.status === "out" });

export function PharmacyTab() {
  const { t } = useLocale();
  const { analytics, board, facilityId, facilityName } = useControlRoom();
  const an = analytics.data;
  const shortItems = an?.pharmacy.short_items ?? NO_ITEMS;
  const short = useShortStock(shortItems, readShort);
  if (!an) return <Loading error={analytics.error} loading={t("common.loading")} />;
  const ph = an.pharmacy;
  const soon = ph.expiry
    .filter((b) => b.bucket === "0-30 days" || b.bucket === "31-90 days")
    .reduce((sum, b) => sum + b.batches, 0);
  const expired = ph.expiry.find((b) => b.bucket === "expired")?.batches ?? 0;
  const published = (board.data?.facilities ?? []).filter(
    (f) => f.publish_pharmacy_stock && (!facilityId || f.facility_id === facilityId),
  );
  const showFacilityCol = !facilityId && shortItems.some((item) => Boolean(item.facility_name));
  const currencyUnits = { lakh: t("monitor.unitLakh"), crore: t("monitor.unitCrore") };
  const byFormLocalized = ph.by_form.map((row) => ({ ...row, formLabel: formatDosageForm(row.form, t) }));
  const expiryLocalized = ph.expiry.map((row) => ({ ...row, bucketLabel: formatExpiryBucket(row.bucket, t) }));

  return (
    <div className="space-y-4">
      <StatGrid columns={6}>
        <Stat
          label={t("monitor.an.stockValue")}
          value={compactRupees(ph.stock_value, currencyUnits)}
          title={rupees.format(ph.stock_value)}
          hint={rupees.format(ph.stock_value)}
        />
        <Stat label={t("monitor.ph.items")} value={whole.format(ph.items)} />
        <Stat
          label={t("monitor.an.stockShort")}
          value={whole.format(ph.below_reorder)}
          hint={t("monitor.ph.belowReorderHint", { total: ph.below_reorder + ph.out_of_stock })}
          tone={ph.below_reorder ? "text-amber-700" : undefined}
        />
        <Stat label={t("monitor.ph.out")} value={whole.format(ph.out_of_stock)} tone={ph.out_of_stock ? "text-red-700" : undefined} />
        <Stat label={t("monitor.ph.expiring90")} value={whole.format(soon)} hint={t("monitor.ph.batchesHint")} />
        <Stat label={t("monitor.ph.expired")} value={whole.format(expired)} tone={expired ? "text-red-700" : undefined} />
      </StatGrid>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title={t("monitor.an.stockFormTitle")}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={byFormLocalized} margin={{ top: 8, right: 16, bottom: 28, left: 16 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="formLabel" interval={0} angle={-25} textAnchor="end" height={54} tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} tickFormatter={(v: number) => compactRupees(v, currencyUnits)} width={72} />
              <Tooltip formatter={(v: number) => rupees.format(v)} />
              <Bar dataKey="value" name={t("monitor.an.stockValue")} fill={C.orange} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title={t("monitor.an.expiryTitle")} note={t("monitor.an.expiryNote")}>
          <ResponsiveContainer>
            <BarChart maxBarSize={40} data={expiryLocalized} margin={{ top: 8, right: 16, bottom: 28, left: -8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
              <XAxis dataKey="bucketLabel" interval={0} angle={-20} textAnchor="end" height={54} tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="batches" name={t("monitor.an.batches")} fill={C.red} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">{t("monitor.ph.shortTitle")}</h2>
        {shortItems.length > 0 ? (
          <ShortStockControls
            id="monitor-short"
            query={short.query}
            setQuery={short.setQuery}
            filter={short.filter}
            setFilter={short.setFilter}
            shown={short.shown.length}
            total={shortItems.length}
          />
        ) : null}
        <div className="max-h-96 overflow-auto rounded border border-border">
          <table className="min-w-full text-sm">
            <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("monitor.ph.medicine")}</th>
                {showFacilityCol ? <th className="px-3 py-2">{t("monitor.colFacility")}</th> : null}
                <th className="px-3 py-2">{t("monitor.ph.form")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.ph.available")}</th>
                <th className="px-3 py-2 text-right">{t("monitor.ph.reorderAt")}</th>
                <th className="px-3 py-2">{t("monitor.colStatus")}</th>
              </tr>
            </thead>
            <tbody>
              {short.shown.length === 0 ? (
                <tr>
                  <td colSpan={showFacilityCol ? 6 : 5} className="px-3 py-6 text-center text-muted-foreground">
                    {shortItems.length === 0 ? t("monitor.ph.noneShort") : t("monitor.ph.noneMatch")}
                  </td>
                </tr>
              ) : (
                short.shown.map((item) => (
                  <tr key={`${item.facility_id ?? ""}-${item.name}-${item.form}`} className="border-t border-border">
                    <td className="px-3 py-2 font-medium">{item.name}</td>
                    {showFacilityCol ? <td className="px-3 py-2 text-muted-foreground">{item.facility_name ? facilityName(item.facility_id, item.facility_name) : "—"}</td> : null}
                    <td className="px-3 py-2">{formatDosageForm(item.form, t)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{whole.format(item.available)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{item.reorder_level === null ? "—" : whole.format(item.reorder_level)}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${item.status === "out" ? "border-red-300 bg-red-100 text-red-800" : "border-amber-300 bg-amber-100 text-amber-900"}`}
                      >
                        {item.status === "out" ? t("monitor.ph.statusOut") : t("monitor.ph.statusLow")}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">{t("monitor.ph.qrTitle")}</h2>
        <p className="text-sm text-muted-foreground">{t("monitor.ph.qrNote")}</p>
        {published.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("monitor.ph.qrNone")}</p>
        ) : (
          <div className="flex flex-wrap gap-3">
            {published.map((f) => {
              const url = stockUrl(f.facility_id);
              return (
                <a
                  key={f.facility_id}
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex w-48 flex-col items-center gap-2 rounded-lg border border-border bg-white p-3 text-center text-black hover:border-primary"
                >
                  <span className="text-sm font-semibold">{facilityName(f.facility_id, f.name)}</span>
                  <QRCode value={url} size={140} />
                  <span className="text-xs underline">{t("monitor.ph.openStock")}</span>
                </a>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
