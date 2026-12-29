"use client";

import { formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";

import { Order, TaskQueueProps } from "./Taskqueue.types";
import { PRIORITY_SORT_ORDER, PRIORITY_STYLES } from "./Taskqueue.constants";

const SEX: Record<string, MessageKey> = {
  male: "common.sexMale", m: "common.sexMale",
  female: "common.sexFemale", f: "common.sexFemale",
  other: "common.sexOther", unknown: "common.sexUnknown",
};
const ORDER_TYPE: Record<string, MessageKey> = {
  lab: "doctor.orderType.lab",
  radiology: "doctor.orderType.radiology",
  procedure: "doctor.orderType.procedure",
  pharmacy: "doctor.orderType.pharmacy",
  blood: "doctor.orderType.blood",
};
const PRIORITY: Record<Order["priority"], MessageKey> = {
  stat: "doctor.orderPriority.stat",
  urgent: "doctor.orderPriority.urgent",
  routine: "doctor.orderPriority.routine",
};
const STATUS: Record<string, MessageKey> = {
  placed: "nurse.taskStatus.placed",
  accepted: "nurse.taskStatus.accepted",
  in_progress: "nurse.taskStatus.inProgress",
};

function isPending(status: Order["status"]): boolean {
  return status !== "completed" && status !== "cancelled";
}

export default function TaskQueue({
  orders,
  onAccept,
  onCheckOff,
  showHeader = false,
  emptyText,
}: TaskQueueProps) {
  const { t } = useLocale();
  // A value this list doesn't know is shown as it came, not hidden.
  const word = (map: Record<string, MessageKey>, value?: string | null) =>
    value ? (map[value.toLowerCase()] ? t(map[value.toLowerCase()]) : value.replace(/_/g, " ")) : null;

  const pendingOrders = orders
    .filter((order) => isPending(order.status))
    .slice()
    .sort((a, b) => {
      const pDiff =
        (PRIORITY_SORT_ORDER[a.priority] ?? 99) -
        (PRIORITY_SORT_ORDER[b.priority] ?? 99);
      if (pDiff !== 0) return pDiff;
      return new Date(b.ordered_at).getTime() - new Date(a.ordered_at).getTime();
    });

  if (pendingOrders.length === 0) {
    return (
      <div className="surface-card p-6">
        <p className="text-sm text-muted-foreground">{emptyText ?? t("nurse.taskQueueEmpty")}</p>
      </div>
    );
  }

  const hasDiagnosticOrders = pendingOrders.some(
    (order) => order.order_type === "lab" || order.order_type === "radiology",
  );

  return (
    <div className="surface-card overflow-hidden">
      {showHeader ? (
        <div className="border-b border-border px-6 py-4">
          <h2 className="text-lg font-semibold">{t("nurse.taskQueueTitle")}</h2>
        </div>
      ) : null}

      {hasDiagnosticOrders ? (
        <div className="border-b border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          {t("nurse.taskDoneInDepartment")}
        </div>
      ) : null}

      <div className="overflow-x-auto">
        <table className="min-w-full border-collapse">
          <thead className="bg-muted">
            <tr>
              <th className="px-4 py-3 text-left">{t("nurse.taskColOrder")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColPatient")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColPriority")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColStatus")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColOrdered")}</th>
              <th className="sticky right-0 bg-muted px-4 py-3 text-left">{t("nurse.taskColAction")}</th>
            </tr>
          </thead>

          <tbody>
            {pendingOrders.map((order: Order) => {
              const canAccept = order.status === "placed" && Boolean(onAccept);
              const diagnostic = order.order_type === "lab" || order.order_type === "radiology";
              const canComplete =
                !diagnostic && (order.status === "accepted" || order.status === "in_progress");

              return (
                <tr key={order.id} className="border-b border-border last:border-none">
                  <td className="px-4 py-3 text-sm font-mono">
                    {order.order_number ?? order.id.slice(0, 8)}
                    <span className="block font-sans text-xs text-muted-foreground">{word(ORDER_TYPE, order.order_type)}</span>
                  </td>
                  <td className="px-4 py-3 text-sm">
                    {order.patient_name ? (
                      <>
                        <span className="font-medium">{order.patient_name}</span>
                        <span className="block min-w-[11rem] text-xs text-muted-foreground">
                          {[
                            order.patient_uhid,
                            order.patient_age_years == null ? null : t("nurse.taskAge", { years: order.patient_age_years }),
                            word(SEX, order.patient_sex),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        {order.ward_name ? (
                          <span className="block text-xs text-muted-foreground">
                            {order.ward_name}
                            {order.bed_number ? ` · ${t("nurse.taskBed", { bed: order.bed_number })}` : ""}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-danger">{t("nurse.taskPatientUnknown")}</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    <span
                      className={`rounded-full px-2 py-1 text-xs font-medium ${PRIORITY_STYLES[order.priority]}`}
                    >
                      {word(PRIORITY, order.priority)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-sm">{word(STATUS, order.status)}</td>
                  <td className="px-4 py-3 text-sm" suppressHydrationWarning>
                    {formatDateTime(order.ordered_at)}
                    {order.accepted_at ? (
                      <span className="block text-xs text-muted-foreground">
                        {t("nurse.taskAcceptedAt", { time: formatDateTime(order.accepted_at) })}
                      </span>
                    ) : null}
                  </td>
                  <td className="sticky right-0 bg-card px-4 py-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      {canAccept ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          onClick={() => void onAccept?.(order.id)}
                        >
                          {t("nurse.taskAccept")}
                        </button>
                      ) : null}
                      {canComplete ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => void onCheckOff(order.id)}
                        >
                          {t("nurse.taskMarkCompleted")}
                        </button>
                      ) : diagnostic ? (
                        <span
                          className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                          title={t("nurse.taskDoneInDepartment")}
                        >
                          {t("nurse.taskByDepartment")}
                        </span>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
