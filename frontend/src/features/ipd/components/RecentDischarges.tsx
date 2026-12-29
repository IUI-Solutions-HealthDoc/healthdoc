"use client";

import { useState } from "react";

import { formatDateTime, getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { PrintWindowBlocked } from "@/lib/print-document";

import { printDischargeSummary, type DischargeListItem } from "../api/ipd";

const SHOWN = 10;

/** The latest discharges, each with its summary to print for the patient. */
export function RecentDischarges({ discharges }: { discharges: DischargeListItem[] }) {
  const { t } = useLocale();
  const [error, setError] = useState<string | null>(null);

  async function print(admissionId: string) {
    setError(null);
    try {
      await printDischargeSummary(admissionId);
    } catch (reason) {
      setError(reason instanceof PrintWindowBlocked ? t("lab.errPrintBlocked") : getUserFacingError(reason, t("ipd.recent.errPrint")));
    }
  }

  if (discharges.length === 0) return null;
  return (
    <section className="surface-card space-y-3 p-5 text-sm">
      <h2 className="text-base font-semibold">{t("ipd.recent.title")}</h2>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      <ul className="divide-y divide-border">
        {discharges.slice(0, SHOWN).map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
            <div>
              <p className="font-medium">{item.patient_name}</p>
              <p className="text-xs text-muted-foreground">
                {[item.patient_uhid, `${item.ward_name} ${t("ipd.bedShort")} ${item.bed_number}`, formatDateTime(item.discharged_at)]
                  .filter(Boolean).join(" · ")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void print(item.admission_id)}
              className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted"
            >
              {t("ipd.recent.print")}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
