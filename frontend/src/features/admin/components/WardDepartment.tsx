"use client";

import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import type { Department } from "@/features/admin/api/departments";
import { useLocale } from "@/lib/i18n";

/**
 * Which department a ward belongs to. Mount it with the ward as its key.
 *
 * It has its own Save, a reason and a question first: this box used to sit in
 * the "Add bed" row and save on a pick, so an admin choosing a department for
 * one new bed moved all 34 beds of the ward to another HOD (QA, 26 Dec 2026).
 */
export function WardDepartment({ wardName, departmentId, departments, beds, occupied, busy, onSave }: {
  wardName: string;
  departmentId: string | null;
  departments: Department[];
  /** Null while the ward's beds are loading. */
  beds: number | null;
  occupied: number | null;
  busy: boolean;
  /** Resolves when the page has shown the result, saved or not. */
  onSave: (departmentId: string | null, reason: string) => Promise<void>;
}) {
  const { t, localizeField } = useLocale();
  const [picked, setPicked] = useState(departmentId ?? "");
  const [reason, setReason] = useState("");
  const [asking, setAsking] = useState(false);

  const named = (id: string | null) => {
    const department = departments.find((item) => item.id === id);
    return department ? localizeField(department.name, department.name_hi) : null;
  };
  const from = named(departmentId);
  const to = named(picked || null);
  const changed = picked !== (departmentId ?? "");
  const input = "mt-1 rounded-md border border-border px-2 py-2";

  const effect = from && to
    ? t("admin.wards.moveEffect", { from, to })
    : to
      ? t("admin.wards.moveEffectGiven", { to })
      : t("admin.wards.moveEffectNone", { from: from ?? "" });

  return (
    <fieldset className="space-y-2 border-t border-border pt-4">
      <legend className="sr-only">{t("admin.wards.departmentTitle")}</legend>
      <p className="text-sm font-medium">{t("admin.wards.departmentTitle")}</p>
      <p className="text-sm text-muted-foreground">{t("admin.wards.departmentHint")}</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">
          <span className="block text-muted-foreground">{t("monitor.department")}</span>
          <select value={picked} disabled={busy} onChange={(e) => setPicked(e.target.value)} className={input}>
            <option value="">{t("admin.wards.noDepartment")}</option>
            {/* A department closed since stays listed while it is this ward's. */}
            {departments.filter((d) => d.is_active || d.id === departmentId).map((d) => (
              <option key={d.id} value={d.id}>{localizeField(d.name, d.name_hi)}</option>
            ))}
          </select>
        </label>
        {changed ? (
          <label className="min-w-64 flex-1 text-sm">
            <span className="block text-muted-foreground">{t("admin.ui.reasonForTheChange")}</span>
            <input value={reason} maxLength={300} disabled={busy} onChange={(e) => setReason(e.target.value)}
              placeholder={t("forms.required")} className={`${input} w-full`} />
          </label>
        ) : null}
        <button type="button" disabled={busy || !changed || reason.trim().length < 3} onClick={() => setAsking(true)}
          className="rounded-md border border-border px-4 py-2 text-sm font-medium disabled:opacity-50">
          {t("admin.wards.departmentSave")}
        </button>
      </div>

      <Modal
        open={asking}
        onClose={() => setAsking(false)}
        title={t("admin.wards.moveTitle", { name: wardName })}
        disableClose={busy}
        actions={
          <>
            <Button variant="outlined" onClick={() => setAsking(false)} disabled={busy}>{t("common.cancel")}</Button>
            <Button variant="contained" onClick={async () => { await onSave(picked || null, reason.trim()); setAsking(false); }} disabled={busy}>
              {t("admin.wards.moveConfirm")}
            </Button>
          </>
        }
      >
        <p className="text-sm">
          {beds === null || occupied === null
            ? t("admin.wards.moveWhole", { name: wardName })
            : t("admin.wards.moveCount", { name: wardName, beds, occupied })}{" "}
          {effect}
        </p>
      </Modal>
    </fieldset>
  );
}
