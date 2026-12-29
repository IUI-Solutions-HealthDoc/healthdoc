"use client";

import { useState } from "react";

import { TablePager } from "@/components/tables/TablePager";
import { formatDateTime } from "@/lib/api";
import { formatDurationMinutes } from "@/lib/format-duration";
import { useLocale, type MessageKey } from "@/lib/i18n";

import type { PendingLabOrder } from "./types";

const DAY = 24 * 60;

const STATUS: Record<string, { labelKey: MessageKey; tone: string }> = {
  placed: { labelKey: "hod.labStatus.ordered", tone: "bg-slate-100 text-slate-800" },
  accepted: { labelKey: "hod.labStatus.accepted", tone: "bg-sky-100 text-sky-900" },
  in_progress: { labelKey: "hod.labStatus.inProgress", tone: "bg-amber-100 text-amber-900" },
  completed: { labelKey: "hod.labStatus.awaitingVerification", tone: "bg-indigo-100 text-indigo-900" },
};

/** Tests ordered by the department that have no reported result yet, oldest first. */
export function OutstandingLabWork({
  orders,
  nowMs,
  timezone,
}: {
  orders: PendingLabOrder[];
  nowMs: number;
  timezone: string;
}) {
  const { locale, t } = useLocale();
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(10);
  // A refresh can shorten the list below the page being read.
  const shownPage = Math.min(page, Math.max(0, Math.ceil(orders.length / rowsPerPage) - 1));
  const rows = orders.slice(shownPage * rowsPerPage, (shownPage + 1) * rowsPerPage);

  const usualTime = (minutes: number | null) => {
    if (minutes === null) return "—";
    if (minutes === DAY) return t("hod.oneDay");
    if (minutes > 0 && minutes % DAY === 0) return t("hod.days", { n: minutes / DAY });
    return formatDurationMinutes(minutes, locale);
  };

  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">{t("hod.ui.outstandingLabWorkCount", { count: orders.length })}</h2>
      {orders.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("hod.nothingOutstanding")}</p>
      ) : (
        <div className="surface-card overflow-hidden">
          <div className="max-h-[28rem] overflow-auto">
            <table className="min-w-full border-collapse text-sm">
              <thead className="sticky top-0 z-[1] bg-muted">
                <tr>
                  <th className="px-4 py-3 text-left">{t("common.patient")}</th>
                  <th className="px-4 py-3 text-left">{t("lab.col.test")}</th>
                  <th className="px-4 py-3 text-left">{t("common.status")}</th>
                  <th className="px-4 py-3 text-left">{t("hod.col.ordered")}</th>
                  <th className="px-4 py-3 text-left">{t("hod.col.usualTime")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((order) => {
                  const elapsed =
                    order.elapsed_minutes ??
                    Math.max(0, Math.floor((nowMs - new Date(order.created_at).getTime()) / 60_000));
                  const overdue = order.is_overdue ?? elapsed > (order.estimated_minutes ?? DAY);
                  const status = STATUS[order.status];
                  return (
                    <tr
                      key={order.lab_order_item_id}
                      className={`border-b border-border last:border-none ${overdue ? "bg-red-50/50" : ""}`}
                    >
                      <td className="px-4 py-3">
                        <span className="block font-medium">{order.patient_name}</span>
                        <span className="block text-xs text-muted-foreground">{order.patient_identifier}</span>
                      </td>
                      <td className="px-4 py-3">
                        <span className="block">{order.test_name}</span>
                        <span className="block text-xs text-muted-foreground">{order.accession_number}</span>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${
                            status?.tone ?? "bg-muted text-muted-foreground"
                          }`}
                        >
                          {status ? t(status.labelKey) : order.status.replaceAll("_", " ")}
                        </span>
                        {overdue ? (
                          <span className="ml-2 inline-block rounded bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800">
                            {t("hod.overdueWithDuration", { duration: formatDurationMinutes(elapsed, locale) })}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDateTime(order.created_at, timezone, locale)}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{usualTime(order.estimated_minutes)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <TablePager
            count={orders.length}
            page={shownPage}
            rowsPerPage={rowsPerPage}
            onPageChange={setPage}
            onRowsPerPageChange={(size) => {
              setRowsPerPage(size);
              setPage(0);
            }}
          />
        </div>
      )}
    </section>
  );
}
