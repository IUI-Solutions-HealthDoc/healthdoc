"use client";

/**
 * Equipment service record (NABH).
 *
 * Lives on the department screen rather than a page of its own: a maintenance
 * log belongs to a machine, a machine belongs to a department, and the people
 * who record service are the technicians operating it — lab_tech and
 * radiology_tech are on the endpoint's role list alongside admin.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { listDepartments } from "@/features/admin/api/departments";
import { listEquipment, type EquipmentItem } from "@/features/equipment/api";
import { fieldsFromError } from "@/lib/field-errors";
import type { Department } from "@/features/admin/api/departments";
import { ApiError, formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useCurrentUser } from "@/features/session/useCurrentUser";

import { createMaintenanceLog, listMaintenanceLogs } from "./api";
import type { MaintenanceLog, MaintenanceType } from "./types";

const TYPE_KEYS: Record<MaintenanceType, MessageKey> = {
  preventive: "maintenance.type.preventive",
  breakdown: "maintenance.type.breakdown",
  calibration: "maintenance.type.calibration",
  qa_check: "maintenance.type.qa_check",
};

const PAGE_SIZE = 20;

export function MaintenanceLogPanel({ refreshSignal = 0 }: { refreshSignal?: number } = {}) {
  const { t, locale, localizeField } = useLocale();
  const { user } = useCurrentUser();
  const roles = user?.roles ?? [];
  // Matches backend app.wards.scope.FACILITY_WIDE_ROLES so a department-scoped
  // HOD (including doctor+hod) is locked to their own department's equipment.
  const isHodDeptLocked =
    roles.includes("hod") &&
    !roles.some((r) => ["admin", "nurse", "supervisor", "superadmin"].includes(r)) &&
    Boolean(user?.department?.id);
  const hodDeptId = user?.department?.id ?? "";

  const [logs, setLogs] = useState<MaintenanceLog[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [debouncedFilter, setDebouncedFilter] = useState("");

  const [machineId, setMachineId] = useState("");
  const [departmentId, setDepartmentId] = useState(isHodDeptLocked ? hodDeptId : "");
  const [type, setType] = useState<MaintenanceType>("preventive");
  const [performedAt, setPerformedAt] = useState("");
  const [vendor, setVendor] = useState("");
  const [downtime, setDowntime] = useState("");
  const [notes, setNotes] = useState("");
  const [markWorking, setMarkWorking] = useState(true);
  // Asked only for a breakdown on a machine the register calls working.
  const [worksNow, setWorksNow] = useState<"" | "yes" | "no">("");
  const [machines, setMachines] = useState<EquipmentItem[] | null>(null);
  const [machinesFailed, setMachinesFailed] = useState(false);
  const [badFields, setBadFields] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (isHodDeptLocked && hodDeptId) setDepartmentId(hodDeptId);
  }, [isHodDeptLocked, hodDeptId]);

  const matchedMachine = useMemo(() => {
    const q = machineId.trim().toUpperCase();
    if (!q) return null;
    return (
      machines?.find(
        (m) =>
          (m.asset_tag ?? "").trim().toUpperCase() === q ||
          m.name.trim().toUpperCase() === q,
      ) ?? null
    );
  }, [machineId, machines]);
  const askWorksNow = type === "breakdown" && matchedMachine?.status === "working";
  const noMachines = machines !== null && machines.length === 0;

  const selectableDepartments = useMemo(
    () => (isHodDeptLocked ? departments.filter((d) => d.id === hodDeptId) : departments),
    [departments, isHodDeptLocked, hodDeptId],
  );

  const filteredMachines = useMemo(() => {
    if (!machines || !departmentId) return machines ?? [];
    const deptMachines = machines.filter((m) => m.department_id === departmentId);
    return deptMachines.length > 0 ? deptMachines : machines;
  }, [machines, departmentId]);

  // The register's machines, so a service record names one of them rather
  // than free text the Equipment page has never heard of (QA 17 Oct 2026).
  const reloadMachines = useCallback(() => {
    listEquipment()
      .then((rows) => {
        setMachinesFailed(false);
        setMachines(
          rows.filter(
            (m) => m.status !== "retired" && (!isHodDeptLocked || m.department_id === hodDeptId),
          ),
        );
      })
      .catch(() => setMachinesFailed(true));
  }, [isHodDeptLocked, hodDeptId]);

  useEffect(() => {
    reloadMachines();
  }, [reloadMachines]);

  useEffect(() => {
    const trimmed = filter.trim();
    if (trimmed === debouncedFilter) return;
    const timer = window.setTimeout(() => setDebouncedFilter(trimmed), 300);
    return () => window.clearTimeout(timer);
  }, [filter, debouncedFilter]);

  useEffect(() => {
    listDepartments()
      .then((res) => setDepartments(res.items))
      .catch(() => setDepartments([]));
  }, []);

  const load = useCallback(async () => {
    try {
      const logResult = await listMaintenanceLogs(debouncedFilter || undefined, page, PAGE_SIZE);
      setLogs(logResult.items);
      setTotal(logResult.total);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("maintenance.loadFailed"));
    }
  }, [debouncedFilter, page, t]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const submit = async () => {
    const missing = new Set<string>();
    if (!machineId.trim()) missing.add("machine_id");
    if (!departmentId) missing.add("department_id");
    if (!performedAt) missing.add("performed_at");
    if (!vendor.trim()) missing.add("performed_by_vendor");
    if (type === "breakdown" && downtime.trim() === "") missing.add("downtime_minutes");
    if (askWorksNow && !worksNow) missing.add("works_now");
    if (missing.size) {
      setBadFields(missing);
      setError(t("maintenance.completeFields"));
      return;
    }
    setBadFields(new Set());
    setSaved(null);
    setBusy(true);
    try {
      await createMaintenanceLog({
        machine_id: machineId.trim(),
        equipment_id: matchedMachine?.id ?? null,
        department_id: departmentId,
        maintenance_type: type,
        // datetime-local gives a naive string; the server wants an instant.
        performed_at: new Date(performedAt).toISOString(),
        performed_by_vendor: vendor.trim() || null,
        // Empty is null, not 0 — "not recorded" and "no downtime" are different
        // claims, and a QA reviewer reading a run of zeros would conclude the
        // machines never went down.
        downtime_minutes: downtime.trim() === "" ? null : Number(downtime),
        notes: notes.trim() || null,
        mark_equipment_working: Boolean(
          matchedMachine &&
            (matchedMachine.status === "down" || matchedMachine.status === "maintenance") &&
            markWorking,
        ),
        mark_equipment_down: askWorksNow && worksNow === "no",
      });
      setMachineId("");
      setPerformedAt("");
      setVendor("");
      setDowntime("");
      setNotes("");
      setWorksNow("");
      setError(null);
      setSaved(t("maintenance.recorded"));
      reloadMachines();
      await load();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("maintenance.recordFailed"));
      setBadFields(
        fieldsFromError(reason, {
          machine_not_registered: ["machine_id"],
          machine_retired: ["machine_id"],
          equipment_out_of_scope: ["machine_id", "department_id"],
          equipment_department_mismatch: ["machine_id", "department_id"],
          performed_by_required: ["performed_by_vendor"],
          downtime_required: ["downtime_minutes"],
          department_not_found: ["department_id"],
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  const departmentName = (id: string) => {
    const dept = departments.find((d) => d.id === id);
    return dept ? localizeField(dept.name, dept.name_hi) : id;
  };

  return (
    <div className="space-y-6">
      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {saved ? (
        <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">{saved}</p>
      ) : null}
      <div className="rounded border border-border p-4">
        <h2 className="text-base font-semibold">{t("maintenance.recordServiceTitle")}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t("maintenance.registerHint")}</p>
        {machinesFailed ? (
          <p role="alert" className="mt-3 text-sm text-danger">
            {t("maintenance.machinesFailed")}{" "}
            <button type="button" className="underline" onClick={reloadMachines}>
              {t("common.retry")}
            </button>
          </p>
        ) : null}
        {/* With no machine there is nothing to record a service against. */}
        {noMachines ? (
          <p className="mt-3 rounded-md bg-muted p-3 text-sm">
            {t(isHodDeptLocked ? "maintenance.noMachinesInDepartment" : "maintenance.noMachinesHere")}
          </p>
        ) : (
        <>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <label htmlFor="maintenance-machine-id" className="text-sm">
            <span className="block text-muted-foreground">
              {t("maintenance.machine")} <span className="text-danger">*</span>
            </span>
            <select
              id="maintenance-machine-id"
              name="machine_id"
              className="mt-1 w-full rounded border border-gray-300 bg-white p-2"
              aria-invalid={badFields.has("machine_id") ? true : undefined}
              value={machineId}
              onChange={(e) => {
                const val = e.target.value;
                setMachineId(val);
                const found = machines?.find(
                  (m) =>
                    (m.asset_tag ?? "").trim().toUpperCase() === val.trim().toUpperCase() ||
                    m.name.trim().toUpperCase() === val.trim().toUpperCase(),
                );
                if (found?.department_id && !isHodDeptLocked) {
                  setDepartmentId(found.department_id);
                }
              }}
            >
              <option value="">
                {machines === null ? t("common.loading") : t("maintenance.chooseMachine")}
              </option>
              {filteredMachines.map((m) => {
                const value = m.asset_tag ?? m.name;
                return (
                  <option key={m.id} value={value}>
                    {m.name}
                    {m.asset_tag ? ` (${m.asset_tag})` : ""}
                    {m.location ? ` · ${m.location}` : ""}
                  </option>
                );
              })}
            </select>
          </label>
          <label htmlFor="maintenance-department" className="text-sm">
            <span className="block text-muted-foreground">
              {t("maintenance.department")} <span className="text-danger">*</span>
            </span>
            <select
              id="maintenance-department"
              name="department_id"
              className="mt-1 w-full rounded border border-gray-300 p-2 disabled:bg-gray-100"
              aria-invalid={badFields.has("department_id") ? true : undefined}
              value={departmentId}
              disabled={isHodDeptLocked}
              onChange={(e) => {
                const nextDept = e.target.value;
                setDepartmentId(nextDept);
                if (
                  nextDept &&
                  matchedMachine?.department_id &&
                  matchedMachine.department_id !== nextDept
                ) {
                  setMachineId("");
                }
              }}
            >
              {!isHodDeptLocked ? <option value="">{t("common.selectEllipsis")}</option> : null}
              {selectableDepartments.map((d) => (
                <option key={d.id} value={d.id}>
                  {localizeField(d.name, d.name_hi)}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="maintenance-type" className="text-sm">
            <span className="block text-muted-foreground">
              {t("maintenance.type")} <span className="text-danger">*</span>
            </span>
            <select
              id="maintenance-type"
              name="maintenance_type"
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={type}
              onChange={(e) => setType(e.target.value as MaintenanceType)}
            >
              {(Object.keys(TYPE_KEYS) as MaintenanceType[]).map((value) => (
                <option key={value} value={value}>
                  {t(TYPE_KEYS[value])}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="maintenance-performed-at" className="text-sm">
            <span className="block text-muted-foreground">
              {t("maintenance.performedAt")} <span className="text-danger">*</span>
            </span>
            <input
              id="maintenance-performed-at"
              name="performed_at"
              type="datetime-local"
              className="mt-1 w-full rounded border border-gray-300 p-2"
              aria-invalid={badFields.has("performed_at") ? true : undefined}
              value={performedAt}
              onChange={(e) => setPerformedAt(e.target.value)}
            />
          </label>
          <label htmlFor="maintenance-vendor" className="text-sm">
            <span className="block text-muted-foreground">
              {t("maintenance.vendor")} <span className="text-danger">*</span>
            </span>
            <input
              id="maintenance-vendor"
              name="performed_by_vendor"
              className="mt-1 w-full rounded border border-gray-300 p-2"
              aria-invalid={badFields.has("performed_by_vendor") ? true : undefined}
              placeholder={t("maintenance.vendorPlaceholder")}
              value={vendor}
              onChange={(e) => setVendor(e.target.value)}
            />
          </label>
          <label htmlFor="maintenance-downtime" className="text-sm">
            <span className="block text-muted-foreground">
              {t("maintenance.downtimeMinutes")}
              {type === "breakdown" ? <span className="text-danger"> *</span> : null}
            </span>
            <input
              id="maintenance-downtime"
              name="downtime_minutes"
              type="number"
              min="0"
              className="mt-1 w-full rounded border border-gray-300 p-2"
              aria-invalid={badFields.has("downtime_minutes") ? true : undefined}
              placeholder={type === "breakdown" ? undefined : t("maintenance.downtimePlaceholder")}
              value={downtime}
              onChange={(e) => setDowntime(e.target.value)}
            />
          </label>
        </div>
        <label htmlFor="maintenance-notes" className="mt-3 block text-sm">
          <span className="block text-muted-foreground">{t("maintenance.notes")}</span>
          <textarea
            id="maintenance-notes"
            name="notes"
            rows={2}
            className="mt-1 w-full rounded border border-gray-300 p-2"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
        {matchedMachine &&
        (matchedMachine.status === "down" || matchedMachine.status === "maintenance") ? (
          <label htmlFor="maintenance-mark-working" className="mt-3 flex items-center gap-2 text-sm">
            <input
              id="maintenance-mark-working"
              name="mark_equipment_working"
              type="checkbox"
              checked={markWorking}
              onChange={(e) => setMarkWorking(e.target.checked)}
            />
            <span>{t("maintenance.returnMachineWorking", { name: matchedMachine.name })}</span>
          </label>
        ) : null}
        {askWorksNow ? (
          <fieldset
            className={`mt-3 text-sm ${badFields.has("works_now") ? "rounded border border-danger p-2" : ""}`}
            aria-invalid={badFields.has("works_now") ? true : undefined}
          >
            <legend className="text-muted-foreground">
              {t("maintenance.worksNow", { name: matchedMachine?.name ?? "" })} <span className="text-danger">*</span>
            </legend>
            <div className="mt-1 flex flex-wrap gap-4">
              {(["yes", "no"] as const).map((answer) => (
                <label key={answer} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="works_now"
                    checked={worksNow === answer}
                    onChange={() => setWorksNow(answer)}
                  />
                  {t(answer === "yes" ? "maintenance.worksNowYes" : "maintenance.worksNowNo")}
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
        <button
          type="button"
          disabled={busy || machines === null}
          onClick={() => void submit()}
          className="mt-4 rounded bg-blue-700 px-4 py-2 text-sm text-white disabled:bg-gray-300"
        >
          {t("maintenance.recordService")}
        </button>
        </>
        )}
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold">{t("maintenance.serviceHistory")}</h2>
          <input
            id="maintenance-history-filter"
            name="history_machine_filter"
            aria-label={t("maintenance.filterByMachine")}
            className="rounded border border-gray-300 p-1 text-sm"
            placeholder={t("maintenance.filterByMachine")}
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setPage(1);
            }}
          />
          <span className="text-xs text-muted-foreground">
            {total === 1 ? t("maintenance.totalOne") : t("maintenance.totalCount", { total })}
          </span>
        </div>

        {logs === null ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : logs.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {filter ? t("maintenance.noServiceForMachine", { machine: filter }) : t("maintenance.noServiceRecorded")}
          </p>
        ) : (
          <ul className="space-y-2">
            {logs.map((log) => (
              <li key={log.id} className="rounded border border-border p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{log.machine_id}</span>
                  {/* The same label as the Type dropdown, not the stored value
                      ("preventive", "qa check"); QA 12 Oct 2026. */}
                  <span className="rounded bg-muted px-2 py-0.5 text-xs">
                    {log.maintenance_type in TYPE_KEYS
                      ? t(TYPE_KEYS[log.maintenance_type as MaintenanceType])
                      : log.maintenance_type.replace("_", " ")}
                  </span>
                </div>
                <p className="mt-1 text-muted-foreground">
                  {departmentName(log.department_id)} ·{" "}
                  {/* Day-first, 24-hour, India time: toLocaleString() with no
                      locale printed 10/9/2026, 3:46:00 PM for 9 October. */}
                  {formatDateTime(log.performed_at, undefined, locale)}
                  {log.performed_by_vendor ? ` · ${log.performed_by_vendor}` : ""}
                </p>
                <p className="mt-1 text-muted-foreground">
                  {t("maintenance.downtimeLabel")}{" "}
                  {log.downtime_minutes === null
                    ? t("maintenance.downtimeNotRecorded")
                    : t("maintenance.downtimeMinutesValue", { minutes: log.downtime_minutes })}
                </p>
                {log.notes ? <p className="mt-1">{log.notes}</p> : null}
              </li>
            ))}
          </ul>
        )}
        {Math.ceil(total / PAGE_SIZE) > 1 ? (
          <div className="flex items-center justify-between pt-2 text-sm">
            <span className="text-muted-foreground">
              {t("maintenance.pageOf", { page, totalPages: Math.ceil(total / PAGE_SIZE) })}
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
                disabled={page >= Math.ceil(total / PAGE_SIZE)}
                onClick={() => setPage((p) => Math.min(Math.ceil(total / PAGE_SIZE), p + 1))}
                className="rounded border border-border px-3 py-1 text-xs disabled:opacity-40"
              >
                {t("common.next")}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
