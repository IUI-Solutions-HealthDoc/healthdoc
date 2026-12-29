"use client";

/**
 * A facility's machines and whether they work. Anyone who uses a machine can
 * report it down (with what is wrong) or back in service; only an admin
 * registers or retires one. Not-working machines sort first. A failed load
 * says so: an empty list would read as "this hospital has no equipment".
 *
 * Each machine may belong to a department. An HOD sees only their own
 * department's machines (owner decision, 15 Dec 2026); the admin assigns them.
 */
import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { listDepartments, type Department } from "@/features/admin/api/departments";
import { ApiError, formatDateTime, newIdempotencyKey } from "@/lib/api";
import { humanizeCode } from "@/lib/format-age";
import { useLocale } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";

import {
  EQUIPMENT_CATEGORIES,
  changeEquipmentStatus,
  equipmentHistory,
  listEquipment,
  registerEquipment,
  setEquipmentDepartment,
  type EquipmentCategory,
  type EquipmentEvent,
  type EquipmentItem,
  type EquipmentStatus,
} from "./api";

const BADGE: Record<EquipmentStatus, string> = {
  working: "bg-emerald-100 text-emerald-800",
  down: "bg-red-100 text-red-800",
  maintenance: "bg-amber-100 text-amber-900",
  retired: "bg-slate-100 text-slate-600",
};

export function EquipmentRegister() {
  const { t } = useLocale();
  const { user } = useAuth();
  // The server is the authority (register and retire are admin-only there);
  // this only hides controls an admin's colleagues cannot use.
  const isAdmin = user?.role === "admin";
  const [items, setItems] = useState<EquipmentItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);

  useEffect(() => {
    if (!isAdmin) return;
    listDepartments()
      .then((page) => setDepartments(page.items.filter((d) => d.is_active)))
      .catch(() => setDepartments([]));
  }, [isAdmin]);

  const load = useCallback(async () => {
    try {
      setItems(await listEquipment());
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("equipment.errLoad"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const notWorking = items?.filter((item) => item.status === "down" || item.status === "maintenance").length ?? 0;

  return (
    <PageShell>
      <PageHeader
        title={t("equipment.title")}
        subtitle={t("equipment.intro")}
        actions={<RefreshButton onClick={() => void load()} loading={items === null && !error} />}
      />
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {user?.role === "hod" ? (
        <p className="text-sm text-muted-foreground">{t("equipment.hodScopeNotice")}</p>
      ) : null}
      {isAdmin ? <RegisterForm departments={departments} onSaved={() => void load()} /> : null}
      {items === null && !error ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
      {items ? (
        <>
          <p className="text-sm">{t("equipment.summary", { total: items.length, down: notWorking })}</p>
          {items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {user?.role === "hod" ? t("equipment.emptyHod") : t("equipment.empty")}
            </p>
          ) : (
            <ul className="space-y-2">
              {items.map((item) => (
                <EquipmentRow key={item.id} item={item} isAdmin={isAdmin} departments={departments} onChanged={() => void load()} />
              ))}
            </ul>
          )}
        </>
      ) : null}
    </PageShell>
  );
}

function RegisterForm({ departments, onSaved }: { departments: Department[]; onSaved: () => void }) {
  const { t } = useLocale();
  const [name, setName] = useState("");
  const [category, setCategory] = useState<EquipmentCategory>("other");
  const [location, setLocation] = useState("");
  const [assetTag, setAssetTag] = useState("");
  const [critical, setCritical] = useState(false);
  const [departmentId, setDepartmentId] = useState("");
  const [serialNumber, setSerialNumber] = useState("");
  const [manufacturer, setManufacturer] = useState("");
  const [vendorName, setVendorName] = useState("");
  const [amcExpiryDate, setAmcExpiryDate] = useState("");
  const [pmIntervalDays, setPmIntervalDays] = useState("");
  const [nextPmDueAt, setNextPmDueAt] = useState("");
  const [nextCalibrationDueAt, setNextCalibrationDueAt] = useState("");
  const [showNabhFields, setShowNabhFields] = useState(false);
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    const cleanLocation = location.trim();
    if (cleanLocation && !/[A-Za-z\u0900-\u097F]/.test(cleanLocation)) {
      setError(t("equipment.errInvalidLocation"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await registerEquipment(
        {
          name: name.trim(),
          category,
          location: cleanLocation || null,
          asset_tag: assetTag.trim() || null,
          is_critical: critical,
          department_id: departmentId || null,
          serial_number: serialNumber.trim() || null,
          manufacturer: manufacturer.trim() || null,
          vendor_name: vendorName.trim() || null,
          amc_expiry_date: amcExpiryDate || null,
          pm_interval_days: pmIntervalDays.trim() ? Number(pmIntervalDays) : null,
          next_pm_due_at: nextPmDueAt || null,
          next_calibration_due_at: nextCalibrationDueAt || null,
        },
        key,
      );
      setName("");
      setLocation("");
      setAssetTag("");
      setSerialNumber("");
      setManufacturer("");
      setVendorName("");
      setAmcExpiryDate("");
      setPmIntervalDays("");
      setNextPmDueAt("");
      setNextCalibrationDueAt("");
      setCritical(false);
      setKey(newIdempotencyKey());
      onSaved();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("equipment.errSave"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-3 rounded border border-border p-4 md:grid-cols-6">
      <label className="text-sm md:col-span-2">
        <span className="text-muted-foreground">{t("equipment.name")}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
      </label>
      <label className="text-sm">
        <span className="text-muted-foreground">{t("equipment.category")}</span>
        <select value={category} onChange={(e) => setCategory(e.target.value as EquipmentCategory)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5">
          {EQUIPMENT_CATEGORIES.map((value) => (
            <option key={value} value={value}>
              {t(`equipment.category.${value}` as "equipment.category.other")}
            </option>
          ))}
        </select>
      </label>
      <label className="text-sm">
        <span className="text-muted-foreground">{t("equipment.location")}</span>
        <input value={location} onChange={(e) => setLocation(e.target.value)} maxLength={120} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
      </label>
      <label className="text-sm">
        <span className="text-muted-foreground">{t("equipment.department")}</span>
        <select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5">
          <option value="">{t("equipment.facilityWideOption")}</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </label>
      <label className="text-sm">
        <span className="text-muted-foreground">{t("equipment.assetTag")}</span>
        <input value={assetTag} onChange={(e) => setAssetTag(e.target.value)} maxLength={60} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
      </label>
      <div className="md:col-span-6">
        <button
          type="button"
          onClick={() => setShowNabhFields((v) => !v)}
          className="text-xs text-primary underline"
        >
          {showNabhFields ? t("equipment.hideNabhFields") : t("equipment.showNabhFields")}
        </button>
      </div>
      {showNabhFields ? (
        <>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.serialNumber")}</span>
            <input value={serialNumber} onChange={(e) => setSerialNumber(e.target.value)} maxLength={100} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.manufacturer")}</span>
            <input value={manufacturer} onChange={(e) => setManufacturer(e.target.value)} maxLength={120} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.vendor")}</span>
            <input value={vendorName} onChange={(e) => setVendorName(e.target.value)} maxLength={120} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.amcExpiry")}</span>
            <input type="date" value={amcExpiryDate} onChange={(e) => setAmcExpiryDate(e.target.value)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.pmIntervalDays")}</span>
            <input type="number" min="1" value={pmIntervalDays} onChange={(e) => setPmIntervalDays(e.target.value)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.nextPmDue")}</span>
            <input type="date" value={nextPmDueAt} onChange={(e) => setNextPmDueAt(e.target.value)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
          <label className="text-sm">
            <span className="text-muted-foreground">{t("equipment.nextCalibrationDue")}</span>
            <input type="date" value={nextCalibrationDueAt} onChange={(e) => setNextCalibrationDueAt(e.target.value)} className="mt-1 w-full rounded-md border border-border px-2 py-1.5" />
          </label>
        </>
      ) : null}
      <div className="flex flex-col justify-end gap-2 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={critical} onChange={(e) => setCritical(e.target.checked)} />
          {t("equipment.critical")}
        </label>
        <button type="submit" disabled={busy || !name.trim()} className="rounded-md bg-primary px-3 py-1.5 font-medium text-white disabled:opacity-50">
          {t("equipment.register")}
        </button>
      </div>
      {error ? (
        <p className="text-sm text-danger md:col-span-6" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function EquipmentRow({
  item,
  isAdmin,
  departments,
  onChanged,
}: {
  item: EquipmentItem;
  isAdmin: boolean;
  departments: Department[];
  onChanged: () => void;
}) {
  const { t } = useLocale();
  const [next, setNext] = useState<EquipmentStatus | "">("");
  const [reason, setReason] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<EquipmentEvent[] | null>(null);

  const options: EquipmentStatus[] = (["working", "down", "maintenance", ...(isAdmin ? (["retired"] as const) : [])] as EquipmentStatus[]).filter(
    (status) => status !== item.status,
  );
  const needsReason = next !== "";

  async function submit() {
    if (!next || busy || (needsReason && !reason.trim())) return;
    setBusy(true);
    setError(null);
    try {
      await changeEquipmentStatus(item.id, { status: next, reason: reason.trim() || null }, key);
      setNext("");
      setReason("");
      setKey(newIdempotencyKey());
      // An open history showed the new entry only after History was clicked
      // again (QA 17 Oct 2026).
      if (history) setHistory(await equipmentHistory(item.id));
      onChanged();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("equipment.errSave"));
    } finally {
      setBusy(false);
    }
  }

  async function changeDepartment(value: string) {
    setBusy(true);
    setError(null);
    try {
      await setEquipmentDepartment(item.id, value || null);
      onChanged();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("equipment.errSave"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleHistory() {
    if (history) {
      setHistory(null);
      return;
    }
    try {
      setHistory(await equipmentHistory(item.id));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("equipment.errLoad"));
    }
  }

  return (
    <li className="rounded border border-border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">
            {item.name}
            {item.is_critical ? <span className="ml-2 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">{t("equipment.critical")}</span> : null}
            {item.pm_overdue ? <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">{t("equipment.pmOverdueBadge")}</span> : null}
            {item.calibration_overdue ? <span className="ml-2 rounded bg-rose-100 px-1.5 py-0.5 text-xs text-rose-800">{t("equipment.calibrationOverdueBadge")}</span> : null}
          </p>
          <p className="text-xs text-muted-foreground">
            {[t(`equipment.category.${item.category}` as "equipment.category.other"), item.location, item.asset_tag, item.serial_number].filter(Boolean).join(" · ")}
          </p>
          {(item.vendor_name || item.amc_expiry_date || item.next_pm_due_at || item.next_calibration_due_at) ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {[
                item.vendor_name ? `${t("equipment.vendor")}: ${item.vendor_name}` : null,
                item.amc_expiry_date ? `${t("equipment.amcExpiry")}: ${item.amc_expiry_date}` : null,
                item.next_pm_due_at ? `${t("equipment.nextPmDue")}: ${item.next_pm_due_at}` : null,
                item.next_calibration_due_at ? `${t("equipment.nextCalibrationDue")}: ${item.next_calibration_due_at}` : null,
              ].filter(Boolean).join(" · ")}
            </p>
          ) : null}
        </div>
        <div className="text-right">
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${BADGE[item.status]}`}>{t(`equipment.status.${item.status}` as "equipment.status.working")}</span>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("equipment.since")} {formatDateTime(item.status_since)}
          </p>
          {item.status_reason ? <p className="text-xs">{item.status_reason}</p> : null}
          <p className="text-xs text-muted-foreground">
            {item.last_service_at
              ? t("equipment.lastService", { when: formatDateTime(item.last_service_at), kind: humanizeCode(item.last_service_type) })
              : t("equipment.noServiceYet")}
          </p>
        </div>
      </div>
      {item.status === "retired" ? (
        // Retiring hid the History link too, so who reported the faults and
        // why it was retired could no longer be read (QA 16 Oct 2026).
        <div className="mt-2">
          <button type="button" onClick={() => void toggleHistory()} className="text-xs underline">
            {history ? t("equipment.hideHistory") : t("equipment.showHistory")}
          </button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select value={next} onChange={(e) => setNext(e.target.value as EquipmentStatus | "")} className="rounded-md border border-border px-2 py-1 text-xs">
            <option value="">{t("equipment.changeStatus")}</option>
            {options.map((status) => (
              <option key={status} value={status}>
                {t(`equipment.status.${status}` as "equipment.status.working")}
              </option>
            ))}
          </select>
          {needsReason ? (
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              aria-label={t(next === "working" ? "equipment.repairNote" : "equipment.reasonPlaceholder")}
              placeholder={t(next === "working" ? "equipment.repairNote" : "equipment.reasonPlaceholder")}
              className="min-w-64 flex-1 rounded-md border border-border px-2 py-1 text-xs"
            />
          ) : null}
          {next ? (
            <button
              type="button"
              disabled={busy || (needsReason && !reason.trim())}
              onClick={() => void submit()}
              className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              {t("common.save")}
            </button>
          ) : null}
          <button type="button" onClick={() => void toggleHistory()} className="text-xs underline">
            {history ? t("equipment.hideHistory") : t("equipment.showHistory")}
          </button>
          {isAdmin ? (
            <select
              aria-label={t("equipment.department")}
              value={item.department_id ?? ""}
              disabled={busy}
              onChange={(e) => void changeDepartment(e.target.value)}
              className="rounded-md border border-border px-2 py-1 text-xs"
            >
              <option value="">{t("equipment.noDepartment")}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          ) : null}
        </div>
      )}
      {error ? (
        <p className="mt-1 text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {history ? (
        <ul className="mt-2 space-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
          {history.map((event, index) => (
            <li key={`${event.changed_at}-${index}`}>
              {formatDateTime(event.changed_at)} ·{" "}
              {event.from_status
                ? t("equipment.historyChange", {
                    from: t(`equipment.status.${event.from_status}` as "equipment.status.working"),
                    to: t(`equipment.status.${event.to_status}` as "equipment.status.working"),
                  })
                : t(`equipment.status.${event.to_status}` as "equipment.status.working")}{" "}
              · {event.changed_by}
              {event.reason ? ` · ${event.reason}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
