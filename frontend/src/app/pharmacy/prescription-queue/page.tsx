"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

import { ApiError, formatDateTime } from "@/lib/api";
import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { PageHeading } from "@/components/common/PageHeading";
import { listPrescriptionQueue } from "@/features/pharmacy/api";
import type { PrescriptionQueueItem } from "@/features/pharmacy/types";
import { useLocale } from "@/lib/i18n";

/**
 * Pharmacy prescription queue (#175).
 *
 * Wrapped in ModuleCapabilityGate: pharmacy is one of the five toggleable
 * modules (facility_modules), and a facility without a pharmacy should be told
 * the module is off, not shown an empty queue that reads as "no work today".
 */
function StatusChip({ status }: { status: string | null }) {
  const { t } = useLocale();
  const label =
    status === null
      ? t("pharmacy.awaitingDispense")
      : status === "dispensed"
        ? t("pharmacy.statusDispensed")
        : status === "partially_dispensed"
          ? t("pharmacy.statusPartiallyDispensed")
          : status.replaceAll("_", " ");
  const tone =
    status === null
      ? "bg-info-muted text-info"
      : status === "dispensed"
        ? "bg-success-muted text-success"
        : "bg-warning-muted text-warning";
  return (
    <span className={`whitespace-nowrap rounded-full px-2 py-1 text-xs font-medium ${tone}`}>
      {label}
    </span>
  );
}

const PAGE_SIZE = 20;

function Queue() {
  const { t } = useLocale();
  const [items, setItems] = useState<PrescriptionQueueItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  // What is being searched for: the box, once the typing stops.
  const [searched, setSearched] = useState("");
  const latest = useRef(0);
  const [statusFilter, setStatusFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const response = await listPrescriptionQueue({
        page,
        page_size: PAGE_SIZE,
        status: statusFilter || undefined,
        q: searched || undefined,
      });
      // A slow answer to an earlier search must not replace the newer one.
      if (request !== latest.current) return;
      setItems(response.items);
      setTotal(response.total);
      setError(null);
    } catch (reason) {
      if (request !== latest.current) return;
      setError(
        reason instanceof ApiError ? reason.message : t("pharmacy.errLoadQueue"),
      );
    }
  }, [page, searched, statusFilter, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <PageHeading titleKey="pharmacy.queueTitle" />
        <button type="button" onClick={() => void load()} className="text-sm underline">
          {t("common.refresh")}
        </button>
      </div>

      <div className="surface-card flex flex-wrap items-center gap-3 p-4">
        <input
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(1);
          }}
          placeholder={t("pharmacy.queueSearchPlaceholder")}
          className="min-w-[220px] flex-1 rounded-md border border-border px-3 py-1.5 text-sm"
        />
        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          aria-label={t("pharmacy.col.dispenseStatus")}
          className="rounded-md border border-border px-3 py-1.5 text-sm"
        >
          <option value="">{t("pharmacy.filterAllStatuses")}</option>
          <option value="pending">{t("pharmacy.awaitingDispense")}</option>
          <option value="partially_dispensed">{t("pharmacy.statusPartiallyDispensed")}</option>
          <option value="dispensed">{t("pharmacy.statusDispensed")}</option>
        </select>
        <span className="text-xs text-muted-foreground">
          {t("pharmacy.queueTotalCount", { total })}
        </span>
      </div>

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      {items && items.length === 0 && (
        <div className="surface-card p-6">
          <p className="text-sm text-muted-foreground">{t(searched || statusFilter ? "pharmacy.queueNoMatch" : "pharmacy.queueEmptyShort")}</p>
        </div>
      )}

      {items && items.length > 0 && (
        <div className="surface-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse">
              <thead className="bg-muted">
                <tr>
                  <th className="px-4 py-3 text-left">{t("pharmacy.col.identifier")}</th>
                  <th className="px-4 py-3 text-left">{t("pharmacy.col.patient")}</th>
                  <th className="px-4 py-3 text-left">{t("pharmacy.col.items")}</th>
                  <th className="px-4 py-3 text-left">{t("pharmacy.col.prescribed")}</th>
                  <th className="px-4 py-3 text-left">{t("pharmacy.col.dispenseStatus")}</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={item.prescription_id}
                    className="border-b border-border last:border-none"
                  >
                    <td className="px-4 py-3 font-mono text-sm">
                      {item.uhid ?? item.thid ?? "—"}
                    </td>
                    <td className="px-4 py-3 font-medium">{item.patient_full_name}</td>
                    <td className="px-4 py-3 text-sm">{item.item_count}</td>
                    <td className="px-4 py-3 text-sm">
                      {formatDateTime(item.prescribed_at)}
                    </td>
                    <td className="px-4 py-3">
                      <StatusChip status={item.dispense_status} />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <Link
                        href={`/pharmacy/dispense?prescription=${item.prescription_id}`}
                        className="text-sm underline"
                      >
                        {t("pharmacy.dispenseAction")}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-border px-4 py-3 text-sm">
              <span className="text-muted-foreground">
                {t("pharmacy.queuePageOf", { page, totalPages })}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="rounded border border-border px-3 py-1 text-xs disabled:opacity-40"
                >
                  {t("common.previous")}
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="rounded border border-border px-3 py-1 text-xs disabled:opacity-40"
                >
                  {t("common.next")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function Page() {
  return (
    <ModuleCapabilityGate module="pharmacy">
      <Queue />
    </ModuleCapabilityGate>
  );
}
