"use client";

import { formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import { Order, TaskQueueProps } from "./Taskqueue.types";
import { PRIORITY_SORT_ORDER, PRIORITY_STYLES } from "./Taskqueue.constants";

function formatAuditStamp(value?: string | null): string | null {
  if (!value) return null;
  return formatDateTime(value);
}

function formatAge(age?: number | null): string | null {
  return age === null || age === undefined ? null : `${age} yrs`;
}

function humanizeSex(sex?: string | null): string | null {
  if (!sex) return null;
  switch (sex.toLowerCase()) {
    case "male":
    case "m":
      return "Male";
    case "female":
    case "f":
      return "Female";
    case "other":
      return "Other";
    case "unknown":
      return "Unknown";
    default:
      return sex.charAt(0).toUpperCase() + sex.slice(1);
  }
}

function humanizeOrderType(type: string): string {
  switch (type.toLowerCase()) {
    case "lab":
      return "Lab";
    case "radiology":
      return "Radiology";
    case "procedure":
      return "Procedure";
    case "pharmacy":
      return "Pharmacy";
    case "blood":
      return "Blood Bank";
    default:
      return type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

function humanizePriority(priority: Order["priority"]): string {
  switch (priority) {
    case "stat":
      return "STAT";
    case "urgent":
      return "Urgent";
    case "routine":
      return "Routine";
    default:
      return priority;
  }
}

function humanizeStatus(status: Order["status"]): string {
  switch (status) {
    case "placed":
      return "Placed";
    case "accepted":
      return "Accepted";
    case "in_progress":
      return "In Progress";
    case "completed":
      return "Completed";
    case "cancelled":
      return "Cancelled";
    default:
      return String(status).replace(/_/g, " ");
  }
}

function isPending(status: Order["status"]): boolean {
  return status !== "completed" && status !== "cancelled";
}

export default function TaskQueue({
  orders,
  onAccept,
  onCheckOff,
  showHeader = false,
}: TaskQueueProps) {
  const { t } = useLocale();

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
        <p className="text-sm text-muted-foreground">{t("nurse.taskQueueEmpty")}</p>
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
              <th className="px-4 py-3 text-left">{t("nurse.taskColType")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColPriority")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColStatus")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColOrdered")}</th>
              <th className="px-4 py-3 text-left">{t("nurse.taskColAccepted")}</th>
              <th className="sticky right-0 bg-muted px-4 py-3 text-left">{t("nurse.taskColAction")}</th>
            </tr>
          </thead>

          <tbody>
            {pendingOrders.map((order: Order) => {
              const canAccept = order.status === "placed" && Boolean(onAccept);
              const diagnostic = order.order_type === "lab" || order.order_type === "radiology";
              const canComplete =
                !diagnostic && (order.status === "accepted" || order.status === "in_progress");
              const acceptedLabel = formatAuditStamp(order.accepted_at);

              return (
                <tr key={order.id} className="border-b border-border last:border-none">
                  <td className="px-4 py-3 text-sm font-mono">
                    {order.order_number ?? order.id.slice(0, 8)}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    {order.patient_name ? (
                      <>
                        <span className="font-medium">{order.patient_name}</span>
                        <span className="block min-w-[13rem] text-xs text-muted-foreground">
                          {[
                            order.patient_uhid,
                            formatAge(order.patient_age_years),
                            humanizeSex(order.patient_sex),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        {order.ward_name ? (
                          <span className="block text-xs text-muted-foreground">
                            {order.ward_name}
                            {order.bed_number ? ` · Bed ${order.bed_number}` : ""}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-danger">{t("nurse.taskPatientUnknown")}</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm">{humanizeOrderType(order.order_type)}</td>
                  <td className="px-4 py-3 text-sm">
                    <span
                      className={`rounded-full px-2 py-1 text-xs font-medium ${PRIORITY_STYLES[order.priority]}`}
                    >
                      {humanizePriority(order.priority)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-sm">{humanizeStatus(order.status)}</td>
                  <td className="px-4 py-3 text-sm whitespace-nowrap" suppressHydrationWarning>
                    {formatDateTime(order.ordered_at)}
                  </td>
                  <td
                    className="px-4 py-3 text-sm text-muted-foreground whitespace-nowrap"
                    suppressHydrationWarning
                  >
                    {acceptedLabel ?? "—"}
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
