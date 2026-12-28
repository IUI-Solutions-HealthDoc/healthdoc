"use client";

import { useLocale } from "@/lib/i18n";
import type { useBookableProviders } from "../useBookableProviders";
import { FIELD, FIELD_ERROR, LABEL } from "./dialogStyles";

/** The doctors on duty, and why there are none: not chosen yet, nobody rostered, or not loaded. */
export function ProviderSelect({ id, value, onChange, roster, options, departmentChosen }: {
  id: string;
  value: string;
  onChange: (doctorId: string) => void;
  roster: ReturnType<typeof useBookableProviders>;
  options: { id: string; name: string }[];
  departmentChosen: boolean;
}) {
  const { t } = useLocale();
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{t("receptionist.doctorProviderOptional")}</label>
      <select
        id={id}
        name="doctor_user_id"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={roster.loading || !departmentChosen}
        className={FIELD}
      >
        <option value="">
          {t(departmentChosen ? "receptionist.anyAvailableProvider" : "receptionist.chooseDepartmentFirst")}
        </option>
        {options.map((doctor) => (
          <option key={doctor.id} value={doctor.id}>{doctor.name}</option>
        ))}
      </select>
      {roster.failed ? (
        <p role="alert" className={`${FIELD_ERROR} flex items-center gap-2`}>
          {t("receptionist.errLoadProviders")}
          <button type="button" onClick={roster.retry} className="font-medium underline">{t("common.retry")}</button>
        </p>
      ) : departmentChosen && !roster.loading && options.length === 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">{t("receptionist.noRosteredProviders")}</p>
      ) : null}
    </div>
  );
}
