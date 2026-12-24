"use client";

import { useState } from "react";

import { useLocale } from "@/lib/i18n";

export interface WardAdmits {
  allowed_sex: string | null;
  min_age_years: number | null;
  max_age_years: number | null;
}

/** Whole years 0 to 120, null when blank, undefined when it is neither. */
function age(text: string): number | null | undefined {
  if (!text.trim()) return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 && value <= 120 ? value : undefined;
}

/** Null when the ages cannot be used. */
export function wardRules(sex: string, min: string, max: string): WardAdmits | null {
  const [low, high] = [age(min), age(max)];
  if (low === undefined || high === undefined) return null;
  if (low !== null && high !== null && low > high) return null;
  return { allowed_sex: sex || null, min_age_years: low, max_age_years: high };
}

/** Who an existing ward admits. Mount it with the ward as its key. */
export function WardRules({ rules, busy, onSave, onInvalid }: {
  rules: WardAdmits;
  busy: boolean;
  onSave: (next: WardAdmits) => void;
  onInvalid: () => void;
}) {
  const { t } = useLocale();
  // "any" and blank mean the same to the server.
  const [sex, setSex] = useState(rules.allowed_sex === "any" ? "" : rules.allowed_sex ?? "");
  const [min, setMin] = useState(rules.min_age_years?.toString() ?? "");
  const [max, setMax] = useState(rules.max_age_years?.toString() ?? "");
  const open = !rules.min_age_years && rules.max_age_years === null && (!rules.allowed_sex || rules.allowed_sex === "any");
  const input = "mt-1 rounded-md border border-border px-2 py-2";

  return (
    <fieldset className="space-y-2 border-t border-border pt-4">
      <legend className="sr-only">{t("admin.wards.rulesTitle")}</legend>
      <p className="text-sm font-medium">{t("admin.wards.rulesTitle")}</p>
      <p className={`text-sm ${open ? "text-amber-800" : "text-muted-foreground"}`}>
        {t(open ? "admin.wards.rulesNone" : "admin.wards.rulesHint")}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">
          <span className="block text-muted-foreground">{t("admin.wards.allowedSex")}</span>
          <select value={sex} disabled={busy} onChange={(e) => setSex(e.target.value)} className={input}>
            <option value="">{t("admin.wards.sexAny")}</option>
            <option value="male">{t("admin.wards.sexMale")}</option>
            <option value="female">{t("admin.wards.sexFemale")}</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="block text-muted-foreground">{t("admin.wards.minAge")}</span>
          <input type="number" min={0} max={120} value={min} disabled={busy}
            onChange={(e) => setMin(e.target.value)} className={`${input} w-24`} />
        </label>
        <label className="text-sm">
          <span className="block text-muted-foreground">{t("admin.wards.maxAge")}</span>
          <input type="number" min={0} max={120} value={max} disabled={busy}
            onChange={(e) => setMax(e.target.value)} className={`${input} w-24`} />
        </label>
        <button type="button" disabled={busy}
          onClick={() => {
            const next = wardRules(sex, min, max);
            if (next) onSave(next);
            else onInvalid();
          }}
          className="rounded-md border border-border px-4 py-2 text-sm font-medium disabled:opacity-50">
          {t("admin.wards.rulesSave")}
        </button>
      </div>
    </fieldset>
  );
}
