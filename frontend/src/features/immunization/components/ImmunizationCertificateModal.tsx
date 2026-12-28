"use client";

import { CheckCircle2, Printer } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";

import type { ImmunizationCertificate } from "../types";

interface ImmunizationCertificateModalProps {
  isOpen: boolean;
  onClose: () => void;
  certificate: ImmunizationCertificate | null;
}

export function ImmunizationCertificateModal({ isOpen, onClose, certificate }: ImmunizationCertificateModalProps) {
  const { locale, t } = useLocale();
  if (!isOpen || !certificate) return null;

  const notRecorded = t("receptionist.scanShare.notRecorded");

  return (
    <Modal
      open
      onClose={onClose}
      title={t("immunization.ui.immunizationRecord")}
      size="md"
      actions={
        <>
          <Button onClick={onClose}>{t("common.close")}</Button>
          <Button variant="contained" startIcon={<Printer className="size-4" />} onClick={() => window.print()}>
            {t("common.print")}
          </Button>
        </>
      }
    >
      <div data-print-document className="space-y-6">
        <div className="border-b border-border pb-4 text-center">
          <p className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
            <CheckCircle2 aria-hidden className="h-3.5 w-3.5" />
            {t("immunization.ui.recordedAdministrations")}
          </p>
          <h2 className="text-xl font-bold tracking-tight text-foreground">{certificate.facility_name}</h2>
          <p className="text-xs text-muted-foreground">{t("immunization.ui.facilityImmunizationRecord")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("immunization.ui.certificateNoCertificateIdIssuedValue", {
              certificate_id: certificate.certificate_id,
              value: formatDateTime(certificate.generated_at, undefined, locale),
            })}
          </p>
        </div>

        <dl className="grid grid-cols-2 gap-4 rounded-lg bg-muted/40 p-4 text-sm sm:grid-cols-4">
          {[
            [t("common.ui.patientName"), certificate.patient_name],
            [t("field.uhid"), certificate.uhid ?? notRecorded],
            [t("common.ui.dateOfBirth"), certificate.dob ? formatDate(certificate.dob, locale) : notRecorded],
            [t("admin.ui.gender"), certificate.gender ? sexLabel(t, certificate.gender) : notRecorded],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="font-semibold text-foreground">{value}</dd>
            </div>
          ))}
        </dl>

        <div>
          <h3 className="mb-2 text-sm font-semibold">{t("immunization.ui.vaccinationAdministrationHistory")}</h3>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/60 text-xs text-muted-foreground">
                <tr>
                  <th className="p-2.5">{t("immunization.record.vaccine")}</th>
                  <th className="p-2.5">{t("immunization.ui.dose")}</th>
                  <th className="p-2.5">{t("common.date")}</th>
                  <th className="p-2.5">{t("immunization.ui.batchLot")}</th>
                  <th className="p-2.5">{t("immunization.record.manufacturer")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {certificate.records.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-4 text-center text-muted-foreground">
                      {t("immunization.ui.noImmunizationRecordsFoundForThis")}
                    </td>
                  </tr>
                ) : (
                  certificate.records.map((record) => (
                    <tr key={record.id}>
                      <td className="p-2.5 font-medium text-foreground">{record.vaccine_name ?? record.vaccine_code}</td>
                      <td className="p-2.5">
                        {t("immunization.ui.doseDoseNumber", { dose_number: record.dose_number })}
                      </td>
                      <td className="p-2.5">{formatDateTime(record.administered_at, undefined, locale)}</td>
                      <td className="p-2.5">{record.batch_number}</td>
                      <td className="p-2.5 text-muted-foreground">{record.manufacturer || notRecorded}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <p className="text-xs text-muted-foreground">{t("immunization.ui.generatedFromFacilityRecordsThisDocument")}</p>
      </div>
    </Modal>
  );
}
