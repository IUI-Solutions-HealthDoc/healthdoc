"use client";

/**
 * Wards and beds. Nothing created beds before (QA 10 Oct 2026): a fresh
 * facility had wards with no beds and nobody could be admitted. Beds are
 * added and taken out of service with a reason, never deleted, because
 * admissions keep pointing at them.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { BED_STATUS_LABELS, type BedStatus } from "@/components/BedGrid/BedGrid.types";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { listDepartments, type Department } from "@/features/admin/api/departments";
import { WardDepartment } from "@/features/admin/components/WardDepartment";
import { WardRules, type WardAdmits } from "@/features/admin/components/WardRules";
import { ApiError, api, newIdempotencyKey } from "@/lib/api";
import { useLocale, translate } from "@/lib/i18n";
import { useRetryKey } from "@/lib/useRetryKey";

interface Ward extends WardAdmits {
  id: string;
  name: string;
  department_id: string | null;
}

interface BedItem {
  bed_id: string;
  bed_number: string;
  status: BedStatus;
  occupant: unknown | null;
  /** Set only when the bed belongs to another department than its ward. */
  department_id: string | null;
}


const BED_NUMBER = /^[A-Za-z0-9]+(?:[ ./-][A-Za-z0-9]+)*$/;
export default function Page() {
  const { t, localizeField } = useLocale();
  const retry = useRetryKey();
  const [wards, setWards] = useState<Ward[] | null>(null);
  const [wardId, setWardId] = useState("");
  const [beds, setBeds] = useState<BedItem[] | null>(null);
  const [number, setNumber] = useState("");
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [editingBedId, setEditingBedId] = useState<string | null>(null);
  const [editBedNumber, setEditBedNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [wardName, setWardName] = useState("");
  const [wardNameHi, setWardNameHi] = useState("");
  const [wardDeptId, setWardDeptId] = useState("");
  const [wardType, setWardType] = useState("");
  const [wardAllowedSex, setWardAllowedSex] = useState("");
  const [wardMinAge, setWardMinAge] = useState("");
  const [wardMaxAge, setWardMaxAge] = useState("");

  // A ward's department decides which HOD sees it on the kitchen, laundry
  // and housekeeping screens (owner decision, 15 Dec 2026).
  useEffect(() => {
    listDepartments()
      .then((page) => setDepartments(page.items))
      .catch((reason) => setError(reason instanceof ApiError ? reason.message : translate("admin.departments.errLoad")));
  }, []);

  const loadWards = useCallback(async (selectId?: string) => {
    try {
      const rows = await api<Ward[]>("/wards");
      setWards(rows);
      if (selectId) {
        setWardId(selectId);
      } else if (rows.length) {
        setWardId((current) => current || rows[0].id);
      }
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("admin.msg.wardsCouldNotBeLoaded"));
    }
  }, []);

  useEffect(() => {
    void loadWards();
  }, [loadWards]);

  // Only the last ward asked for may fill the table.
  const wanted = useRef("");
  const loadBeds = useCallback(async (id: string) => {
    if (!id) return;
    wanted.current = id;
    setBeds(null);
    try {
      const grid = await api<{ items: BedItem[] }>(`/wards/${id}/beds`);
      if (wanted.current === id) setBeds(grid.items);
    } catch (reason) {
      if (wanted.current === id) setError(reason instanceof ApiError ? reason.message : translate("admin.msg.bedsCouldNotBeLoaded"));
    }
  }, []);

  useEffect(() => {
    void loadBeds(wardId);
  }, [wardId, loadBeds]);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      setMessage(done);
      await loadBeds(wardId);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("admin.msg.theChangeWasNotSaved"));
    } finally {
      setBusy(false);
    }
  }

  const addBed = () => run(
    () => api(`/wards/${wardId}/beds`, {
      method: "POST",
      body: JSON.stringify({ bed_number: number.trim() }),
      // The same key for a retry, so a lost reply is answered with the bed it
      // made and not with "already exists".
      idempotencyKey: retry.keyFor(["bed", wardId, number.trim()]),
    }).then(() => {
      retry.saved();
      setNumber("");
    }),
    translate("admin.msg.bedValueAdded", undefined, { value: number.trim().toUpperCase() }),
  );

  const setStatus = (bed: BedItem, status: "vacant" | "maintenance") => run(
    () => api(`/wards/beds/${bed.bed_id}`, {
      method: "PATCH",
      body: JSON.stringify({ status, reason: (reasons[bed.bed_id] ?? "").trim() }),
    }),
    status === "maintenance" ? translate("admin.msg.bedBedNumberTakenOutOf", undefined, { bed_number: bed.bed_number }) : translate("admin.msg.bedBedNumberBackInService", undefined, { bed_number: bed.bed_number }),
  );

  const saveRenameBed = (bed: BedItem) => {
    const nextNum = editBedNumber.trim();
    if (!BED_NUMBER.test(nextNum)) {
      setMessage(null);
      setError(t("admin.wards.invalidBedNumber", { number: nextNum }));
      return;
    }
    void run(
      () =>
        api(`/wards/${wardId}/beds/${bed.bed_id}`, {
          method: "PATCH",
          body: JSON.stringify({
            bed_number: nextNum,
            reason: (reasons[bed.bed_id] ?? "").trim() || undefined,
          }),
        }).then(() => {
          setEditingBedId(null);
          setEditBedNumber("");
        }),
      t("admin.msg.bedRenamed", { oldNumber: bed.bed_number, newNumber: nextNum.toUpperCase() }),
    );
  };

  const ward = wards?.find((w) => w.id === wardId) ?? null;

  const setBedDepartment = (bed: BedItem, departmentId: string) => run(
    () => api(`/wards/${wardId}/beds/${bed.bed_id}/department`, {
      method: "PATCH",
      body: JSON.stringify({ department_id: departmentId || null }),
    }),
    t("admin.beds.departmentSaved", { bed: bed.bed_number }),
  );
  const wardDepartment = departments.find((department) => department.id === ward?.department_id);

  // Cancel throws the draft away. It only hid the form, so the next ward
  // opened with the last one's name, type and ages.
  function closeWardForm() {
    setWardName("");
    setWardNameHi("");
    setWardDeptId("");
    setWardType("");
    setWardAllowedSex("");
    setWardMinAge("");
    setWardMaxAge("");
    setCreateOpen(false);
  }

  async function createWard() {
    const trimmedName = wardName.trim();
    if (!trimmedName) return;
    const minAge = wardMinAge.trim() === "" ? null : Number(wardMinAge);
    const maxAge = wardMaxAge.trim() === "" ? null : Number(wardMaxAge);
    if (
      (minAge !== null && (!Number.isInteger(minAge) || minAge < 0 || minAge > 120)) ||
      (maxAge !== null && (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 120)) ||
      (minAge !== null && maxAge !== null && minAge > maxAge)
    ) {
      setMessage(null);
      setError(t("admin.wards.invalidAgeRange"));
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const created = await api<Ward>("/wards", {
        method: "POST",
        body: JSON.stringify({
          name: trimmedName,
          name_hi: wardNameHi.trim() || null,
          department_id: wardDeptId || null,
          ward_type: wardType || null,
          allowed_sex: wardAllowedSex || null,
          min_age_years: minAge,
          max_age_years: maxAge,
        }),
        idempotencyKey: newIdempotencyKey(),
      });
      closeWardForm();
      await loadWards(created.id);
      setMessage(t("admin.wards.created", { name: created.name }));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.wards.createFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function saveRules(target: Ward, rules: WardAdmits) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const updated = await api<Ward>(`/wards/${target.id}/rules`, { method: "PATCH", body: JSON.stringify(rules) });
      setWards((rows) => rows?.map((w) => (w.id === updated.id ? updated : w)) ?? rows);
      setMessage(t("admin.wards.rulesSaved", { name: updated.name }));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.wards.rulesFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function setWardDepartment(target: Ward, departmentId: string | null, reason: string): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    const body = { department_id: departmentId, reason };
    try {
      const updated = await api<Ward>(`/wards/${target.id}/department`, {
        method: "PATCH",
        body: JSON.stringify(body),
        idempotencyKey: retry.keyFor(["department", target.id, body]),
      });
      retry.saved();
      setWards((rows) => rows?.map((w) => (w.id === updated.id ? { ...w, department_id: updated.department_id } : w)) ?? rows);
      const department = departments.find((d) => d.id === departmentId);
      setMessage(department
        ? t("admin.wards.departmentSaved", { name: target.name, department: localizeField(department.name, department.name_hi) })
        : t("admin.wards.departmentCleared", { name: target.name }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("admin.wards.departmentFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageShell>
      <PageHeader
        title={t("sidebar.wardsBeds")}
        subtitle={t("admin.ui.addBedsToAWardOr")}
        actions={
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(null);
              setMessage(null);
              if (createOpen) closeWardForm();
              else setCreateOpen(true);
            }}
            className="inline-flex h-9 items-center rounded-md bg-primary px-3.5 text-sm font-medium text-white hover:opacity-95 disabled:opacity-50"
          >
            {t("admin.wards.addWard")}
          </button>
        }
      />

      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      {message ? <p role="status" className="text-sm text-success">{message}</p> : null}

      {createOpen ? (
        <section className="surface-card space-y-4 p-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold">{t("admin.wards.createWardTitle")}</h2>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                closeWardForm();
              }}
              className="text-xs text-muted-foreground underline"
            >
              {t("common.cancel")}
            </button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label htmlFor="ward-create-name" className="text-sm">
              <span className="block text-muted-foreground">{t("admin.wards.name")}</span>
              <input
                id="ward-create-name"
                name="ward_name"
                value={wardName}
                maxLength={120}
                onChange={(e) => setWardName(e.target.value)}
                placeholder={t("admin.wards.namePlaceholder")}
                className="mt-1 w-full rounded-md border border-border px-2 py-2"
              />
            </label>
            <label htmlFor="ward-create-name-hi" className="text-sm">
              <span className="block text-muted-foreground">{t("admin.wards.nameHi")}</span>
              <input
                id="ward-create-name-hi"
                name="ward_name_hi"
                value={wardNameHi}
                maxLength={120}
                onChange={(e) => setWardNameHi(e.target.value)}
                className="mt-1 w-full rounded-md border border-border px-2 py-2"
              />
            </label>
            <label htmlFor="ward-create-department" className="text-sm">
              <span className="block text-muted-foreground">{t("admin.wards.departmentOptional")}</span>
              <select
                id="ward-create-department"
                name="ward_department_id"
                value={wardDeptId}
                onChange={(e) => setWardDeptId(e.target.value)}
                className="mt-1 w-full rounded-md border border-border px-2 py-2"
              >
                <option value="">{t("admin.wards.noDepartment")}</option>
                {departments.filter((d) => d.is_active).map((d) => (
                  <option key={d.id} value={d.id}>{localizeField(d.name, d.name_hi)}</option>
                ))}
              </select>
            </label>
            <label htmlFor="ward-create-type" className="text-sm">
              <span className="block text-muted-foreground">{t("admin.wards.wardType")}</span>
              <select
                id="ward-create-type"
                name="ward_type"
                value={wardType}
                onChange={(e) => setWardType(e.target.value)}
                className="mt-1 w-full rounded-md border border-border px-2 py-2"
              >
                <option value="">{t("admin.wards.typeUnspecified")}</option>
                <option value="general">{t("admin.wards.typeGeneral")}</option>
                <option value="icu">{t("admin.wards.typeIcu")}</option>
                <option value="paediatric">{t("admin.wards.typePaediatric")}</option>
                <option value="maternity">{t("admin.wards.typeMaternity")}</option>
                <option value="isolation">{t("admin.wards.typeIsolation")}</option>
                <option value="private">{t("admin.wards.typePrivate")}</option>
                <option value="emergency">{t("admin.wards.typeEmergency")}</option>
              </select>
            </label>
            <label htmlFor="ward-create-sex" className="text-sm">
              <span className="block text-muted-foreground">{t("admin.wards.allowedSex")}</span>
              <select
                id="ward-create-sex"
                name="ward_allowed_sex"
                value={wardAllowedSex}
                onChange={(e) => setWardAllowedSex(e.target.value)}
                className="mt-1 w-full rounded-md border border-border px-2 py-2"
              >
                <option value="">{t("admin.wards.sexAny")}</option>
                <option value="male">{t("admin.wards.sexMale")}</option>
                <option value="female">{t("admin.wards.sexFemale")}</option>
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label htmlFor="ward-create-min-age" className="text-sm">
                <span className="block text-muted-foreground">{t("admin.wards.minAge")}</span>
                <input
                  id="ward-create-min-age"
                  name="ward_min_age_years"
                  type="number"
                  min={0}
                  max={120}
                  value={wardMinAge}
                  onChange={(e) => setWardMinAge(e.target.value)}
                  className="mt-1 w-full rounded-md border border-border px-2 py-2"
                />
              </label>
              <label htmlFor="ward-create-max-age" className="text-sm">
                <span className="block text-muted-foreground">{t("admin.wards.maxAge")}</span>
                <input
                  id="ward-create-max-age"
                  name="ward_max_age_years"
                  type="number"
                  min={0}
                  max={120}
                  value={wardMaxAge}
                  onChange={(e) => setWardMaxAge(e.target.value)}
                  className="mt-1 w-full rounded-md border border-border px-2 py-2"
                />
              </label>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || !wardName.trim()}
              onClick={() => void createWard()}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {t("admin.wards.saveWard")}
            </button>
          </div>
        </section>
      ) : null}

      {wards && wards.length === 0 ? (
        <div className="surface-card flex flex-wrap items-center justify-between gap-3 p-5">
          <p className="text-sm text-muted-foreground">{t("admin.ui.noWardsYetWardsAreCreated")}</p>
          {!createOpen ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setCreateOpen(true)}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              {t("admin.wards.addWard")}
            </button>
          ) : null}
        </div>
      ) : null}

      {wards && wards.length > 0 ? (
        <section className="surface-card space-y-4 p-5">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="block text-muted-foreground">{t("monitor.ward")}</span>
              <select value={wardId} onChange={(e) => setWardId(e.target.value)}
                className="mt-1 rounded-md border border-border px-2 py-2">
                {wards.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </label>
            <label className="text-sm">
              <span className="block text-muted-foreground">{t("admin.ui.newBedNumber")}</span>
              {(() => {
                const prefixCounts = new Map<string, number>();
                let maxNum = 0;
                for (const b of beds ?? []) {
                  const m = /^([A-Za-z]+-)(\d+)$/.exec(b.bed_number.trim());
                  if (m) {
                    prefixCounts.set(m[1], (prefixCounts.get(m[1]) ?? 0) + 1);
                    maxNum = Math.max(maxNum, Number(m[2]));
                  }
                }
                const commonPrefix = [...prefixCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
                const suggested = commonPrefix ? `${commonPrefix}${String(maxNum + 1).padStart(2, "0")}` : null;
                const trimmedNum = number.trim();
                const prefixMismatch = Boolean(
                  commonPrefix && trimmedNum && !trimmedNum.toUpperCase().startsWith(commonPrefix.toUpperCase()),
                );
                return (
                  <>
                    <input
                      value={number}
                      maxLength={20}
                      onChange={(e) => setNumber(e.target.value)}
                      placeholder={suggested ? t("admin.wards.bedExample", { example: suggested }) : t("admin.ui.eG7OrA12")}
                      className="mt-1 rounded-md border border-border px-2 py-2"
                    />
                    {prefixMismatch ? (
                      <span className="mt-1 block text-xs text-amber-700">
                        {t("admin.ui.bedPrefixHint", { prefix: commonPrefix ?? "", example: suggested ?? "" })}
                      </span>
                    ) : null}
                  </>
                );
              })()}
            </label>
            <button type="button" disabled={busy || !wardId || !number.trim()}
              onClick={() => {
                // Same rule as the server (wards/router.BedCreate). Say why
                // instead of silently greying the button out.
                if (!BED_NUMBER.test(number.trim())) {
                  setMessage(null);
                  setError(t("admin.wards.invalidBedNumber", { number: number.trim() }));
                  return;
                }
                void addBed();
              }}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{t("admin.ui.addBed")}</button>
          </div>

          {beds === null ? <p className="text-sm text-muted-foreground">{t("admin.ui.loadingBeds")}</p> : beds.length === 0 ? (
            <p className="text-sm text-amber-800">{t("admin.ui.thisWardHasNoBedsYet")}</p>
          ) : (
            <div className="overflow-x-auto">
            <table className="w-full min-w-[46rem] border-collapse text-sm">
              <thead className="bg-muted">
                <tr>
                  <th className="px-3 py-2 text-left">{t("ipd.bed")}</th>
                  <th className="px-3 py-2 text-left">{t("common.status")}</th>
                  <th className="px-3 py-2 text-left">{t("receptionist.department")}</th>
                  <th className="px-3 py-2 text-left">{t("admin.ui.reasonForTheChange")}</th>
                  <th className="px-3 py-2 text-left">{t("receptionist.action")}</th>
                </tr>
              </thead>
              <tbody>
                {beds.map((bed) => {
                  const occupied = Boolean(bed.occupant);
                  const reason = (reasons[bed.bed_id] ?? "").trim();
                  return (
                    <tr key={bed.bed_id} className="border-b border-border">
                      <td className="px-3 py-2 font-mono">
                        {editingBedId === bed.bed_id ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              value={editBedNumber}
                              maxLength={20}
                              aria-label={t("admin.ui.newBedNumber")}
                              onChange={(e) => setEditBedNumber(e.target.value)}
                              className="w-28 rounded-md border border-border px-2 py-1 font-mono text-xs"
                            />
                            <button
                              type="button"
                              disabled={busy || !editBedNumber.trim()}
                              onClick={() => saveRenameBed(bed)}
                              className="rounded bg-primary px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
                            >
                              {t("common.save")}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setEditingBedId(null);
                                setEditBedNumber("");
                              }}
                              className="text-xs text-muted-foreground underline"
                            >
                              {t("common.cancel")}
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2">
                            <span>{bed.bed_number}</span>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setEditingBedId(bed.bed_id);
                                setEditBedNumber(bed.bed_number);
                              }}
                              className="text-xs text-primary underline disabled:opacity-50"
                            >
                              {t("admin.ui.renameBed")}
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2">{BED_STATUS_LABELS[occupied ? "occupied" : bed.status]}</td>
                      <td className="px-3 py-2">
                        <select value={bed.department_id ?? ""} disabled={busy}
                          aria-label={t("admin.beds.departmentOf", { bed: bed.bed_number })}
                          onChange={(e) => void setBedDepartment(bed, e.target.value)}
                          className="w-full min-w-40 rounded-md border border-border bg-background px-2 py-1">
                          <option value="">
                            {wardDepartment
                              ? t("admin.beds.wardDepartment", { name: localizeField(wardDepartment.name, wardDepartment.name_hi) })
                              : t("admin.beds.wardDepartmentNone")}
                          </option>
                          {departments.filter((department) => department.id !== ward?.department_id).map((department) => (
                            <option key={department.id} value={department.id}>{localizeField(department.name, department.name_hi)}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        {occupied ? <span className="text-muted-foreground">{t("admin.ui.patientAdmitted")}</span> : (
                          <input value={reasons[bed.bed_id] ?? ""} maxLength={300}
                            onChange={(e) => setReasons((r) => ({ ...r, [bed.bed_id]: e.target.value }))}
                            placeholder={t("forms.required")} aria-label={translate("admin.msg.reasonForChangingBedBedNumber", undefined, { bed_number: bed.bed_number })} className="w-full rounded-md border border-border px-2 py-1" />
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {/* A cleaning bed freed here closes its housekeeping turnover with this reason. */}
                        {occupied ? null : bed.status === "maintenance" || bed.status === "cleaning" ? (
                          <button type="button" disabled={busy || reason.length < 3} onClick={() => void setStatus(bed, "vacant")}
                            className="text-xs underline disabled:opacity-50">{t("admin.ui.backInService")}</button>
                        ) : bed.status === "vacant" ? (
                          <button type="button" disabled={busy || reason.length < 3} onClick={() => void setStatus(bed, "maintenance")}
                            className="text-xs underline disabled:opacity-50">{t("admin.ui.outOfService")}</button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          )}
        </section>
      ) : null}

      {ward ? (
        <section className="surface-card space-y-4 p-5" aria-labelledby="ward-settings">
          <h2 id="ward-settings" className="text-base font-semibold">{t("admin.wards.settingsTitle", { name: ward.name })}</h2>
          <WardRules key={`rules-${ward.id}`} rules={ward} busy={busy}
            onSave={(rules) => void saveRules(ward, rules)}
            onInvalid={() => { setMessage(null); setError(t("admin.wards.invalidAgeRange")); }} />
          <WardDepartment key={`department-${ward.id}-${ward.department_id}`} wardName={ward.name} busy={busy}
            departmentId={ward.department_id} departments={departments}
            beds={beds?.length ?? null} occupied={beds?.filter((bed) => bed.occupant).length ?? null}
            onSave={(departmentId, reason) => setWardDepartment(ward, departmentId, reason)} />
        </section>
      ) : null}
    </PageShell>
  );
}
