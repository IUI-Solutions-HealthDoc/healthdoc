"use client";

import { formatAge } from "@/lib/format-age";
import { Suspense, useEffect, useState, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { ApiError, api, formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { sexLabel } from "@/lib/sex-label";
import EMARTable from "@/components/tables/EMARTable";
import type { MedicationRecord } from "@/components/tables/EMARTable";
import MedicationAdministrationModal, {
  PrescriptionOption,
} from "@/features/nurse/components/MedicationAdministrationModal";
import { PageHeading } from "@/components/common/PageHeading";
import { PatientAllergyBanner } from "@/features/doctor/components/PatientAllergyBanner";
import { StoppedNote } from "@/features/prescriptions/StopMedicine";
import { useLocale } from "@/lib/i18n";

interface Admission {
  id: string;
  visit_id: string;
  patient_id: string;
  ward_id: string;
  bed_id: string;
  admitted_at: string;
  reason: string | null;
  status: string;
  patient_name?: string | null;
  patient_identifier?: string | null;
  ward_name?: string | null;
  ward_name_hi?: string | null;
  bed_number?: string | null;
}

interface PatientInfo {
  id: string;
  full_name: string;
  uhid: string;
  sex: string | null;
  age_years: number | null;
  dob: string | null;
}

interface AdmissionInfo {
  id: string;
  admitted_at: string | null;
  ward_name: string;
  ward_name_hi?: string | null;
  bed_number: string;
  reason: string | null;
}

interface AdmissionChart {
  patient: PatientInfo;
  admission: AdmissionInfo;
  medications: PrescriptionOption[];
}

function EmarPageContent() {
  const { t, localizeField } = useLocale();
  const searchParams = useSearchParams();
  const requestedAdmissionId = searchParams.get("admission_id");
  const [admissions, setAdmissions] = useState<Admission[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [chart, setChart] = useState<AdmissionChart | null>(null);
  const [records, setRecords] = useState<MedicationRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Modal states
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [correctionTarget, setCorrectionTarget] = useState<MedicationRecord | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<Admission[]>("/admissions")
      .then((rows) => {
        if (cancelled) return;
        const active = rows.filter((a) => a.status === "admitted");
        setAdmissions(active);
        setSelected((current) => {
          if (requestedAdmissionId && active.some((a) => a.id === requestedAdmissionId)) {
            return requestedAdmissionId;
          }
          if (current && active.some((a) => a.id === current)) return current;
          return active[0]?.id ?? null;
        });
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof ApiError ? reason.message : t("nurse.emar.errLoadAdmissions"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [t, requestedAdmissionId]);

  const loadChartAndRecords = useCallback(async (admissionId: string) => {
    setError(null);
    try {
      const [chartRes, emarRes] = await Promise.all([
        api<AdmissionChart>(`/admissions/${admissionId}/chart`),
        api<MedicationRecord[]>(`/nursing/admissions/${admissionId}/medication-administrations`),
      ]);
      setChart(chartRes);
      setRecords(emarRes);
    } catch (reason: unknown) {
      setError(reason instanceof ApiError ? reason.message : t("nurse.emar.errLoadChart"));
    }
  }, [t]);

  useEffect(() => {
    if (!selected) return;
    void loadChartAndRecords(selected);
  }, [selected, loadChartAndRecords]);

  function handleOpenNewRecord() {
    setCorrectionTarget(null);
    setIsModalOpen(true);
  }

  function handleOpenCorrection(medication: MedicationRecord) {
    setCorrectionTarget(medication);
    setIsModalOpen(true);
  }

  async function handleAcknowledge(medication: MedicationRecord) {
    if (!selected) return;
    try {
      await api(`/nursing/medication-administrations/${medication.id}/acknowledge`, {
        method: "POST",
        body: JSON.stringify({}),
        // Creates nothing: acknowledging an acknowledged dose changes nothing,
        // so a retry is already safe without a key.
        idempotencyKey: null,
      });
      void loadChartAndRecords(selected);
    } catch (reason: unknown) {
      setError(reason instanceof ApiError ? reason.message : t("nurse.emar.errAcknowledge"));
    }
  }

  const stoppedMedicines = (chart?.medications ?? []).filter((medicine) => medicine.status === "stopped");
  const selectedAdmission = admissions?.find((a) => a.id === selected);

  function formatAdmissionOption(admission: Admission): string {
    const patientPart = admission.patient_name
      ? admission.patient_identifier
        ? `${admission.patient_name} (${admission.patient_identifier})`
        : admission.patient_name
      : formatDateTime(admission.admitted_at);
    const wardDisplay = admission.ward_name
      ? localizeField(admission.ward_name, admission.ward_name_hi)
      : null;
    const locationPart = wardDisplay
      ? admission.bed_number
        ? `${wardDisplay} / Bed ${admission.bed_number}`
        : wardDisplay
      : admission.bed_number
        ? `Bed ${admission.bed_number}`
        : null;
    const reasonPart = admission.reason || t("nurse.emarLabelAdmission");
    return [patientPart, locationPart, reasonPart].filter(Boolean).join(" · ");
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <PageHeading titleKey="nurse.emarTitle" />

        {selected && selectedAdmission && (
          <button
            type="button"
            onClick={handleOpenNewRecord}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary/90 shadow-sm"
          >
            {t("nurse.emarRecordDose")}
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-md bg-danger/10 border border-danger/30 p-3 text-sm text-danger">
          {error}
        </div>
      )}

      {admissions !== null && admissions.length === 0 && (
        <div className="surface-card p-6">
          <p className="text-sm text-muted-foreground">{t("nurse.emarNoAdmissions")}</p>
        </div>
      )}

      {admissions && admissions.length > 0 && (
        <label className="block max-w-2xl space-y-1 text-sm">
          <span className="text-muted-foreground">{t("nurse.emarSelectAdmission")}</span>
          <select
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-foreground"
            value={selected ?? ""}
            onChange={(e) => setSelected(e.target.value)}
          >
            {admissions.map((admission) => (
              <option key={admission.id} value={admission.id}>
                {formatAdmissionOption(admission)}
              </option>
            ))}
          </select>
        </label>
      )}

      {/* Patient Demographic & Stay Header (HD-17) */}
      {chart && (
        <div className="surface-card rounded-lg border border-border p-4 bg-muted/20">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <div className="min-w-0 break-words">
              <span className="text-xs text-muted-foreground block">{t("nurse.emarLabelPatient")}</span>
              <span className="font-semibold text-foreground text-base">
                {chart.patient.full_name || t("nurse.ward.unnamedPatient")}
              </span>
              <div className="text-xs text-muted-foreground mt-0.5 font-mono">{t("nurse.ui.uhidUhid", { uhid: chart.patient.uhid })}</div>
            </div>

            <div>
              <span className="text-xs text-muted-foreground block">{t("nurse.emarLabelDemographics")}</span>
              <span className="font-medium text-foreground">
                {formatAge(chart.patient.age_years)} ·{" "}
                {sexLabel(t, chart.patient.sex)}
              </span>
              {chart.patient.dob && (
                <div className="text-xs text-muted-foreground mt-0.5">{t("nurse.ui.dobDob", { dob: formatDate(chart.patient.dob) })}</div>
              )}
            </div>

            <div>
              <span className="text-xs text-muted-foreground block">{t("nurse.emarLabelLocation")}</span>
              <span className="font-medium text-foreground">
                {localizeField(chart.admission.ward_name || t("common.unassigned"), chart.admission.ward_name_hi)}
              </span>
              <div className="text-xs text-muted-foreground mt-0.5">{t("nurse.ui.bedValue", { value: chart.admission.bed_number || "—" })}</div>
            </div>

            <div>
              <span className="text-xs text-muted-foreground block">{t("nurse.emarLabelAdmission")}</span>
              <span className="font-medium text-foreground">
                {chart.admission.admitted_at ? formatDateTime(chart.admission.admitted_at) : "—"}
              </span>
              <div className="text-xs text-muted-foreground mt-0.5 truncate" title={chart.admission.reason ?? ""}>{t("nurse.ui.reason")}{" "}{chart.admission.reason || t("nurse.ui.notSpecified")}
              </div>
            </div>
          </div>
        </div>
      )}

      {selectedAdmission && (
        <PatientAllergyBanner key={selectedAdmission.patient_id} patientId={selectedAdmission.patient_id} />
      )}

      {selected && records === null && !error && (
        <p className="text-sm text-muted-foreground">{t("nurse.emarLoadingChart")}</p>
      )}

      {stoppedMedicines.length > 0 && (
        <section className="surface-card p-4 text-sm" aria-label={t("medicineStop.listTitle")}>
          <h2 className="font-semibold">{t("medicineStop.listTitle")}</h2>
          <ul className="mt-2 space-y-2">
            {stoppedMedicines.map((medicine) => (
              <li key={medicine.id}>
                <span className="font-medium">
                  {[medicine.medicine_name, medicine.dosage].filter(Boolean).join(" · ")}
                </span>
                <StoppedNote medicine={medicine} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {records && (
        <EMARTable
          medications={records}
          onCorrect={handleOpenCorrection}
          onAcknowledge={handleAcknowledge}
        />
      )}

      {selected && selectedAdmission && (
        <MedicationAdministrationModal
          isOpen={isModalOpen}
          onClose={() => {
            setIsModalOpen(false);
            setCorrectionTarget(null);
          }}
          onSuccess={() => {
            void loadChartAndRecords(selected);
          }}
          admissionId={selected}
          patientId={selectedAdmission.patient_id}
          patientName={chart?.patient.full_name ?? selectedAdmission.patient_name ?? null}
          patientUhid={chart?.patient.uhid ?? selectedAdmission.patient_identifier ?? null}
          wardName={
            chart
              ? localizeField(chart.admission.ward_name, chart.admission.ward_name_hi)
              : selectedAdmission.ward_name ?? null
          }
          bedNumber={chart?.admission.bed_number ?? selectedAdmission.bed_number ?? null}
          prescriptionItems={chart?.medications ?? []}
          correctionRecord={correctionTarget}
        />
      )}
    </div>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<p className="p-6 text-sm text-muted-foreground">Loading eMAR…</p>}>
      <EmarPageContent />
    </Suspense>
  );
}
