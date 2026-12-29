"use client";

import { useState } from "react";
import { BadgeCheck, Plus, UserPlus } from "lucide-react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { Modal } from "@/components/ui/Modal";
import { PatientSearch } from "@/features/receptionist/PatientSearch";
import { AbhaIdentityPanel } from "@/features/receptionist/AbhaIdentityPanel";
import { RegistrationForm } from "@/features/receptionist/RegistrationForm";
import { StartVisit } from "@/features/receptionist/StartVisit";
import type { AbhaIdentityLinked, PatientSearchResult } from "@/features/receptionist/types";
import { useLocale } from "@/lib/i18n";

/** Where the desk is with a new patient; null when nobody is being added. */
type Intake = { step: "choose" | "form" | "registered"; withAbha: boolean } | null;

/**
 * Registration (#170).
 *
 * The search is the page and registering is a button, deliberately.
 * Registration is the step that creates duplicates, and a duplicate chart takes
 * a supervisor-approved merge to undo. Putting the search first makes the
 * cheap check the default rather than a discipline.
 */
export default function Page() {
  const [intake, setIntake] = useState<Intake>(null);
  // A new number mounts a new form: its idempotency keys belong to one patient,
  // and a reused key would replay that patient's registration onto the next.
  const [formNumber, setFormNumber] = useState(0);
  const [selected, setSelected] = useState<PatientSearchResult | null>(null);
  // Set when the registration form found this patient's chart through their ABHA.
  const [linkedAbha, setLinkedAbha] = useState<AbhaIdentityLinked | null>(null);
  const { t } = useLocale();

  function startOver(next: Intake) {
    setIntake(next);
    setFormNumber((number) => number + 1);
  }

  function choose(withAbha: boolean) {
    setIntake({ step: "form", withAbha });
  }

  return (
    <PageShell>
      <PageHeader
        title={t("receptionist.registrationTitle")}
        subtitle={t("receptionist.registrationSubtitle")}
        actions={
          <button
            type="button"
            onClick={() => startOver({ step: "choose", withAbha: false })}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-white shadow-sm hover:bg-primary/90"
          >
            <Plus size={16} aria-hidden="true" />
            {t("receptionist.intake.button")}
          </button>
        }
      />

      {intake?.step === "registered" ? null : (
        <>
          <PatientSearch
            selectLabel={t("common.useThisPatient")}
            emptyHint={t("patient.noMatchesRegister")}
            onSelect={(patient) => {
              setSelected(patient);
              setLinkedAbha(null);
            }}
          />
          {selected ? (
            <div className="space-y-4">
              <div className="surface-card flex flex-wrap items-center justify-between gap-3 border border-success/30 bg-success-muted p-4">
                <div>
                  <p className="font-medium">{t("patient.usingExisting")}</p>
                  <p className="text-sm text-muted-foreground">
                    {selected.full_name} · {selected.uhid ?? selected.thid ?? t("patient.uhidPending")}
                  </p>
                </div>
                <button type="button" className="text-sm underline" onClick={() => setSelected(null)}>
                  {t("patient.chooseAnother")}
                </button>
              </div>
              <AbhaIdentityPanel key={`abha-${selected.id}`} patient={selected} linkedAbha={linkedAbha} />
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
            </div>
          ) : null}
        </>
      )}

      <Modal
        open={intake?.step === "choose"}
        onClose={() => startOver(null)}
        title={t("receptionist.intake.title")}
        size="sm"
      >
        <p className="rounded-md border border-warning/30 bg-warning-muted p-3 text-sm">
          {t("receptionist.intake.reminder")}
        </p>
        <div className="mt-4 space-y-3">
          <IntakeOption
            icon={<UserPlus size={20} aria-hidden="true" />}
            label={t("receptionist.intake.standard")}
            hint={t("receptionist.intake.standardHint")}
            onChoose={() => choose(false)}
          />
          <IntakeOption
            icon={<BadgeCheck size={20} aria-hidden="true" />}
            label={t("receptionist.intake.withAbha")}
            hint={t("receptionist.intake.withAbhaHint")}
            onChoose={() => choose(true)}
          />
        </div>
      </Modal>

      {intake ? (
        <RegistrationForm
          key={formNumber}
          open={intake.step === "form"}
          startWithAbha={intake.withAbha}
          onBack={() => setIntake({ ...intake, step: "choose" })}
          onClose={() => startOver(null)}
          onRegistered={() => {
            setSelected(null);
            setIntake({ ...intake, step: "registered" });
          }}
          onAnother={() => startOver({ step: "choose", withAbha: false })}
          onExisting={(patient, linked) => {
            setSelected(patient);
            setLinkedAbha(linked);
            startOver(null);
          }}
        />
      ) : null}
    </PageShell>
  );
}

function IntakeOption({ icon, label, hint, onChoose }: { icon: React.ReactNode; label: string; hint: string; onChoose: () => void }) {
  return (
    <button
      type="button"
      onClick={onChoose}
      className="flex w-full items-center gap-3 rounded-lg border border-border p-4 text-left transition-colors hover:border-primary hover:bg-primary/5 focus:outline-none focus:ring-2 focus:ring-primary/30"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">{icon}</span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </button>
  );
}
