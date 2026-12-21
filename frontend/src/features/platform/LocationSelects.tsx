"use client";

import { useMemo } from "react";

import { INDIAN_STATES, isValidStateCode } from "@/features/receptionist/patientValidation";
import { useLocale } from "@/lib/i18n";

import type { PlatformFacility, PlatformLocations, PlatformStateOption } from "./api";

export const selectInputCls =
  "w-full h-9 rounded-md border border-border bg-background pl-3 pr-9 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-60";

export function isValidIndianStateCode(value: string): boolean {
  return isValidStateCode(value.trim().toUpperCase());
}

function buildStateOptions(
  locations: PlatformLocations | null | undefined,
  facilities?: PlatformFacility[],
): PlatformStateOption[] {
  if (locations && locations.states.length > 0) {
    return locations.states;
  }
  const activeSet = new Set<string>();
  const districtsByState = new Map<string, Set<string>>();
  for (const fac of facilities ?? []) {
    const code = (fac.state_code || "").trim().toUpperCase();
    if (!code) continue;
    activeSet.add(code);
    if (fac.district?.trim()) {
      const set = districtsByState.get(code) ?? new Set<string>();
      set.add(fac.district.trim());
      districtsByState.set(code, set);
    }
  }
  return INDIAN_STATES.map((s) => ({
    code: s.code,
    name: s.name,
    active: activeSet.has(s.code),
    districts: [...(districtsByState.get(s.code) ?? [])].sort((a, b) => a.localeCompare(b)),
  }));
}

export function StateSelect({
  id,
  name,
  value,
  onChange,
  locations,
  facilities,
  disabled,
  invalid,
  includeAllOption = false,
  allOptionLabel,
  ariaLabel,
  className,
}: {
  id: string;
  name?: string;
  value: string;
  onChange: (nextCode: string) => void;
  locations?: PlatformLocations | null;
  facilities?: PlatformFacility[];
  disabled?: boolean;
  invalid?: boolean;
  includeAllOption?: boolean;
  allOptionLabel?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const { t } = useLocale();
  const options = useMemo(() => buildStateOptions(locations, facilities), [locations, facilities]);
  const activeStates = useMemo(() => options.filter((s) => s.active), [options]);
  const otherStates = useMemo(() => options.filter((s) => !s.active), [options]);
  const normalizedValue = value.trim().toUpperCase();
  const hasLegacyValue =
    Boolean(normalizedValue) && !options.some((s) => s.code === normalizedValue);

  return (
    <select
      id={id}
      name={name}
      aria-label={ariaLabel}
      aria-invalid={invalid || undefined}
      disabled={disabled}
      value={normalizedValue}
      onChange={(e) => onChange(e.target.value.trim().toUpperCase())}
      className={className ?? selectInputCls}
    >
      <option value="">
        {includeAllOption
          ? (allOptionLabel ?? t("superadmin.allStates"))
          : t("platform.selectStatePlaceholder")}
      </option>
      {hasLegacyValue ? <option value={normalizedValue}>{normalizedValue}</option> : null}
      {activeStates.length > 0 ? (
        <>
          <optgroup label={t("platform.activeStatesGroup")}>
            {activeStates.map((st) => (
              <option key={st.code} value={st.code}>
                {`${st.code} — ${st.name}`}
              </option>
            ))}
          </optgroup>
          <optgroup label={t("platform.allStatesGroup")}>
            {otherStates.map((st) => (
              <option key={st.code} value={st.code}>
                {`${st.code} — ${st.name}`}
              </option>
            ))}
          </optgroup>
        </>
      ) : (
        options.map((st) => (
          <option key={st.code} value={st.code}>
            {`${st.code} — ${st.name}`}
          </option>
        ))
      )}
    </select>
  );
}

export function DistrictSelect({
  id,
  name,
  stateCode,
  value,
  onChange,
  locations,
  facilities,
  mode,
  disabled,
  ariaLabel,
  className,
}: {
  id: string;
  name?: string;
  stateCode: string;
  value: string;
  onChange: (nextDistrict: string) => void;
  locations?: PlatformLocations | null;
  facilities?: PlatformFacility[];
  mode: "facility" | "officer";
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const { t } = useLocale();
  const normalizedState = stateCode.trim().toUpperCase();
  const districts = useMemo(() => {
    if (!normalizedState) return [];
    const options = buildStateOptions(locations, facilities);
    const match = options.find((s) => s.code === normalizedState);
    const base = match ? [...match.districts] : [];
    const seen = new Set(base.map((d) => d.toLowerCase()));
    for (const fac of facilities ?? []) {
      if ((fac.state_code || "").trim().toUpperCase() !== normalizedState) continue;
      const d = fac.district?.trim();
      if (d && !seen.has(d.toLowerCase())) {
        seen.add(d.toLowerCase());
        base.push(d);
      }
    }
    return base.sort((a, b) => a.localeCompare(b));
  }, [normalizedState, locations, facilities]);

  const trimmedValue = value.trim();
  const hasCustomValue =
    Boolean(trimmedValue) &&
    !districts.some((d) => d.toLowerCase() === trimmedValue.toLowerCase());

  const emptyLabel = !normalizedState
    ? t("platform.selectStateFirst")
    : mode === "officer"
      ? t("platform.wholeStateOption")
      : t("platform.districtChooseOptional");

  return (
    <select
      id={id}
      name={name}
      aria-label={ariaLabel}
      disabled={disabled || !normalizedState}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={className ?? selectInputCls}
    >
      <option value="">{emptyLabel}</option>
      {hasCustomValue ? <option value={trimmedValue}>{trimmedValue}</option> : null}
      {districts.map((district) => (
        <option key={district} value={district}>
          {district}
        </option>
      ))}
    </select>
  );
}
