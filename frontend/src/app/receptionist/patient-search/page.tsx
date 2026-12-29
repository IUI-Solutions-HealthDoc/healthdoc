"use client";

import { useState } from "react";
import { Pencil, Printer } from "lucide-react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { EditPatientModal } from "@/features/receptionist/EditPatientModal";
import { PatientSearch } from "@/features/receptionist/PatientSearch";
import { StartVisit } from "@/features/receptionist/StartVisit";
import { PatientCardModal } from "@/features/receptionist/PatientCardModal";
import type { PatientSearchResult } from "@/features/receptionist/types";
import { useLocale } from "@/lib/i18n";

export default function Page() {
  const { t } = useLocale();
  const [selected, setSelected] = useState<PatientSearchResult | null>(null);
  const [showCard, setShowCard] = useState(false);
  const [editing, setEditing] = useState(false);

  return (
    <PageShell>
      <PageHeader title={t("receptionist.patientSearchTitle")} subtitle={t("receptionist.patientSearchSubtitle")} />

      <PatientSearch onSelect={setSelected} selectLabel={t("common.startVisit")} />

      {selected ? (
        <div className="space-y-4">
          <div className="surface-card flex flex-wrap items-center justify-between gap-3 border border-success/30 bg-success-muted p-4">
            <div>
              <p className="font-medium">{t("common.selectedPatient")}</p>
              <p className="text-sm text-muted-foreground">
                {selected.full_name} · {selected.uhid ?? selected.thid ?? t("patient.uhidPending")}
              </p>
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-semibold hover:bg-muted"
              >
                <Pencil size={14} aria-hidden="true" />
                {t("receptionist.edit.button")}
              </button>
              <button
                type="button"
                onClick={() => setShowCard(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-semibold hover:bg-muted"
              >
                <Printer size={14} />
                {t("card.print")}
              </button>
              <button type="button" className="text-sm underline" onClick={() => setSelected(null)}>
                {t("common.changePatient")}
              </button>
            </div>
          </div>
          <StartVisit
            key={`visit-${selected.id}`}
            patient={{
              id: selected.id,
              full_name: selected.full_name,
              uhid: selected.uhid,
              thid: selected.thid ?? null,
              sex: selected.sex,
              dob: selected.dob,
              age_years: selected.age_years,
            }}
          />

          {editing ? (
            <EditPatientModal
              key={`edit-${selected.id}`}
              patientId={selected.id}
              onClose={() => setEditing(false)}
              onSaved={(saved) =>
                setSelected((current) =>
                  current?.id === saved.id
                    ? { ...current, full_name: saved.full_name, sex: saved.sex, dob: saved.dob, age_years: saved.age_years }
                    : current,
                )
              }
            />
          ) : null}

          {showCard && (
            <PatientCardModal
              open={showCard}
              onClose={() => setShowCard(false)}
              patient={{
                id: selected.id,
                full_name: selected.full_name,
                uhid: selected.uhid,
                thid: selected.thid,
                sex: selected.sex,
                age_years: selected.age_years,
                dob: selected.dob,
              }}
            />
          )}
        </div>
      ) : null}
    </PageShell>
  );
}
