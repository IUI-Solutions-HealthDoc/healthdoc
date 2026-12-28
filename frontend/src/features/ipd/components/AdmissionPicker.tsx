"use client";

/**
 * Choosing an admitted patient for a ward transfer or a discharge. The plain
 * dropdown listed every patient in no order and could not be searched, so
 * finding one meant scrolling the whole list (QA 25 Dec 2026). Patients are
 * grouped by ward in bed order, and found by name, UHID or bed.
 */
import { Search } from "lucide-react";
import { useMemo, useState } from "react";

import { Highlight } from "@/components/ui/Highlight";
import type { Admission } from "@/features/ipd/api/ipd";
import { dayOfStay } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

function BedChip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex min-w-14 shrink-0 justify-center rounded-md bg-primary/10 px-2 py-1 text-xs font-semibold tabular-nums text-primary">
      {children}
    </span>
  );
}

export function AdmissionPicker({
  admissions,
  selectedId,
  onSelect,
}: {
  admissions: Admission[];
  selectedId: string;
  onSelect: (admissionId: string) => void;
}) {
  const { t, localizeField } = useLocale();
  const [query, setQuery] = useState("");
  const [wardId, setWardId] = useState("");

  const wards = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; patients: Admission[] }>();
    for (const admission of admissions) {
      const name = localizeField(admission.ward_name ?? "", admission.ward_name_hi);
      const ward = byId.get(admission.ward_id) ?? { id: admission.ward_id, name, patients: [] };
      ward.patients.push(admission);
      byId.set(admission.ward_id, ward);
    }
    const inBedOrder = (a: Admission, b: Admission) =>
      (a.bed_number ?? "").localeCompare(b.bed_number ?? "", undefined, { numeric: true });
    return [...byId.values()]
      .map((ward) => ({ ...ward, patients: ward.patients.sort(inBedOrder) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [admissions, localizeField]);

  const selected = admissions.find((a) => a.id === selectedId);
  if (selected) {
    return (
      <div>
        <p className="mb-1 text-sm font-semibold">{t("ipd.selectedPatient")}</p>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
          <div className="flex items-center gap-3">
            <BedChip>{selected.bed_number ?? "—"}</BedChip>
            <div>
              <p className="font-semibold">{selected.patient_name ?? selected.patient_identifier ?? "—"}</p>
              <p className="text-xs text-muted-foreground">
                {[
                  selected.patient_identifier,
                  localizeField(selected.ward_name ?? "", selected.ward_name_hi),
                  t("ipd.dayOfStay", { n: dayOfStay(selected.admitted_at) }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </div>
          <button type="button" className="text-xs font-medium text-primary underline" onClick={() => onSelect("")}>
            {t("common.changePatient")}
          </button>
        </div>
      </div>
    );
  }

  if (admissions.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("ipd.noActiveAdmissions")}</p>;
  }

  const needle = query.trim().toLowerCase();
  const matches = (a: Admission) =>
    !needle ||
    [a.patient_name, a.patient_identifier, a.bed_number].some((value) => value?.toLowerCase().includes(needle));
  // A ward chosen earlier may have emptied since; then every ward is shown.
  const chosenWard = wards.some((ward) => ward.id === wardId) ? wardId : "";
  const shown = wards
    .filter((ward) => !chosenWard || ward.id === chosenWard)
    .map((ward) => ({ ...ward, patients: ward.patients.filter(matches) }))
    .filter((ward) => ward.patients.length > 0);
  const count = shown.reduce((sum, ward) => sum + ward.patients.length, 0);
  const chip = (id: string, label: string) => (
    <button
      key={id || "all"}
      type="button"
      aria-pressed={chosenWard === id}
      onClick={() => setWardId(id)}
      className={`rounded-full border px-3 py-1 text-xs font-medium ${chosenWard === id ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:bg-muted"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-2">
      <label htmlFor="ipd-admission-search" className="block text-sm font-semibold">
        {t("ipd.selectAdmission")}
      </label>
      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <input
          id="ipd-admission-search"
          name="admission_search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("ipd.admissionSearchPlaceholder")}
          className="w-full rounded-md border border-border bg-background py-2 pl-9 pr-3 text-sm"
        />
      </div>
      {wards.length > 1 ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("ipd.filterByWard")}>
          {chip("", t("ipd.everyWard"))}
          {wards.map((ward) => chip(ward.id, `${ward.name} (${ward.patients.length})`))}
        </div>
      ) : null}
      <div className="max-h-96 overflow-y-auto rounded-lg border border-border">
        {count === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">{t("ipd.noAdmissionMatches")}</p>
        ) : (
          shown.map((ward) => (
            <section key={ward.id} aria-label={ward.name}>
              <h3 className="sticky top-0 border-b border-border bg-muted px-3 py-1.5 text-xs font-semibold">{ward.name}</h3>
              <ul className="divide-y divide-border">
                {ward.patients.map((admission) => (
                  <li key={admission.id}>
                    <button
                      type="button"
                      onClick={() => onSelect(admission.id)}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-muted/50"
                    >
                      <BedChip>
                        <Highlight text={admission.bed_number ?? "—"} query={query} />
                      </BedChip>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          <Highlight text={admission.patient_name ?? "—"} query={query} />
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          <Highlight text={admission.patient_identifier ?? ""} query={query} />
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t("ipd.dayOfStay", { n: dayOfStay(admission.admitted_at) })}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
      <p className="text-xs text-muted-foreground" role="status">
        {t("ipd.admissionsShown", { shown: count, total: admissions.length })}
      </p>
    </div>
  );
}
