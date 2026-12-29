"use client";

import { useEffect, useMemo, useState } from "react";

import { ApiError } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/format-quantity";
import { useLocale } from "@/lib/i18n";

import { expiryTracker } from "./api";
import {
  BUCKET_LABELS,
  bucketFor,
  type ExpiringBatch,
  type ExpiryBucket,
} from "./types";

const ORDER: ExpiryBucket[] = ["expired", "30", "60", "90"];

const TONE: Record<ExpiryBucket, string> = {
  expired: "bg-danger-muted text-danger",
  "30": "bg-warning-muted text-warning",
  "60": "bg-info-muted text-info",
  "90": "bg-muted text-muted-foreground",
};

/**
 * Expiry tracker, bucketed 30/60/90 (#212).
 *
 * One request at threshold_days=90; the server filters and the client groups.
 * Three requests for three buckets would race each other across a midnight
 * boundary and could show a batch in two buckets at once.
 */
export function ExpiryTracker({ refreshKey = 0 }: { refreshKey?: number }) {
  const { locale, t } = useLocale();
  const [batches, setBatches] = useState<ExpiringBatch[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    expiryTracker(90)
      .then((response) => {
        if (cancelled) return;
        setBatches(response.items);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof ApiError ? reason.message : t("pharmacy.errLoadExpiry"));
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a language change must not read it again
  }, [refreshKey]);

  const grouped = useMemo(() => {
    const groups: Record<ExpiryBucket, ExpiringBatch[]> = {
      expired: [],
      "30": [],
      "60": [],
      "90": [],
    };
    for (const batch of batches ?? []) {
      groups[bucketFor(batch.days_to_expiry)].push(batch);
    }
    // Soonest first inside each bucket — the order stock should be used in.
    for (const bucket of ORDER) {
      groups[bucket].sort((a, b) => a.days_to_expiry - b.days_to_expiry);
    }
    return groups;
  }, [batches]);

  if (error) {
    return (
      <p role="alert" className="text-sm text-danger">
        {error}
      </p>
    );
  }

  if (batches === null) {
    return <p className="text-sm text-muted-foreground">{t("pharmacy.expiry.loading")}</p>;
  }

  return (
    <div className="space-y-4">
      {ORDER.map((bucket) => {
        const rows = grouped[bucket];
        if (rows.length === 0) return null;

        return (
          <section key={bucket} className="surface-card overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-6 py-4">
              <h3 className="text-base font-semibold">{BUCKET_LABELS[bucket]}</h3>
              <span className={`rounded-full px-2 py-1 text-xs font-medium ${TONE[bucket]}`}>
                {rows.length === 1
                  ? t("pharmacy.expiry.batchCount", { count: rows.length })
                  : t("pharmacy.expiry.batchCountPlural", { count: rows.length })}
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] table-fixed border-collapse">
                <colgroup>
                  <col className="w-[34%]" />
                  <col className="w-[16%]" />
                  <col className="w-[22%]" />
                  <col className="w-[10%]" />
                  <col className="w-[18%]" />
                </colgroup>
                <thead className="bg-muted">
                  <tr>
                    <th className="px-4 py-3 text-left">{t("pharmacy.expiry.col.medicine")}</th>
                    <th className="px-4 py-3 text-left">{t("pharmacy.expiry.col.batch")}</th>
                    <th className="px-4 py-3 text-left">{t("pharmacy.expiry.col.expires")}</th>
                    <th className="px-4 py-3 text-right">{t("pharmacy.expiry.col.quantity")}</th>
                    <th className="px-4 py-3 text-left">{t("pharmacy.expiry.col.location")}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((batch) => (
                    <tr key={batch.batch_id} className="border-b border-border last:border-none">
                      <td className="break-words px-4 py-3 font-medium">{batch.item_name}</td>
                      <td className="break-words px-4 py-3 font-mono text-sm">{batch.batch_number}</td>
                      <td className="px-4 py-3 text-sm">
                        {formatDate(batch.expiry_date, locale)}
                        <span className="ml-2 text-muted-foreground">
                          {batch.days_to_expiry < 0
                            ? t("pharmacy.expiry.daysAgo", { days: Math.abs(batch.days_to_expiry) })
                            : t("pharmacy.expiry.daysIn", { days: batch.days_to_expiry })}
                        </span>
                      </td>
                      {/* Quantity stays a string — trimmed without parseFloat. */}
                      <td className="px-4 py-3 text-right text-sm tabular-nums">
                        {formatQuantity(batch.quantity)}
                      </td>
                      <td className="break-words px-4 py-3 text-sm">{batch.stock_location_name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}

      {batches.length === 0 && (
        <div className="surface-card p-6">
          <p className="text-sm text-muted-foreground">
            {t("pharmacy.expiry.empty")}
          </p>
        </div>
      )}
    </div>
  );
}

export default ExpiryTracker;
