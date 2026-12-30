"use client";

import { useState } from "react";

import { ReasonDialog } from "@/components/common/ReasonDialog";
import { toast } from "@/components/ui/toast";
import { api, formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

/** The stop on a prescribed medicine, as the server sends it. */
export interface MedicineStopInfo {
  status: string;
  stopped_at?: string | null;
  stopped_by_name?: string | null;
  stop_reason?: string | null;
}

/** Nothing more is given or handed out of it. */
export function medicineEnded(medicine: { status: string }): boolean {
  return medicine.status === "stopped" || medicine.status === "cancelled";
}

/** Who stopped it, when and why. Nothing for a medicine that goes on. */
export function StoppedNote({ medicine }: { medicine: MedicineStopInfo }) {
  const { t, locale } = useLocale();
  if (medicine.status === "cancelled") {
    return <span className="block text-xs font-medium text-muted-foreground">{t("medicineStop.cancelled")}</span>;
  }
  if (medicine.status !== "stopped") return null;
  return (
    <span className="block text-xs font-medium text-danger">
      {t("medicineStop.stoppedBy", {
        when: medicine.stopped_at ? formatDateTime(medicine.stopped_at, undefined, locale) : "—",
        name: medicine.stopped_by_name || "—",
      })}
      {medicine.stop_reason ? ` ${t("medicineStop.reasonGiven", { reason: medicine.stop_reason })}` : ""}
    </span>
  );
}

export function StopMedicineButton<Item>({ itemId, medicineName, onStopped }: {
  itemId: string;
  medicineName: string;
  /** Gets the stopped medicine as the server now has it. */
  onStopped: (item: Item) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t("medicineStop.buttonFor", { name: medicineName })}
        className="shrink-0 rounded-md border border-danger/40 px-3 py-1.5 text-xs font-semibold text-danger hover:bg-danger/10"
      >
        {t("medicineStop.button")}
      </button>
      {open ? (
        <ReasonDialog
          title={t("medicineStop.title", { name: medicineName })}
          label={t("medicineStop.reasonLabel")}
          confirmLabel={t("medicineStop.confirm")}
          onClose={() => setOpen(false)}
          onConfirm={async (reason, idempotencyKey) => {
            const item = await api<Item>(`/orders/prescriptions/items/${itemId}/stop`, {
              method: "POST",
              body: JSON.stringify({ reason }),
              idempotencyKey,
            });
            setOpen(false);
            toast.success(t("medicineStop.done", { name: medicineName }));
            onStopped(item);
          }}
        >
          <p className="text-muted-foreground">{t("medicineStop.explain")}</p>
        </ReasonDialog>
      ) : null}
    </>
  );
}
