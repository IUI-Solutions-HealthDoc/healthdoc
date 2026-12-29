"use client";

import { formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { frequencyLabel, routeLabel } from "@/features/doctor/lib/formatters";
import { ResultRowsTable, type ResultRow } from "@/features/lab/components/ResultRowsTable";
import type { PortalDocumentDetail } from "../api";

const AUTHOR_LABELS: Record<string, MessageKey> = {
  prescription: "patientPortal.author.prescription",
  lab_report: "patientPortal.author.lab_report",
  radiology: "patientPortal.author.radiology",
  discharge_summary: "patientPortal.author.discharge_summary",
  vaccine: "patientPortal.author.vaccine",
};

/** Who the name on the document is: a vaccine is given by a nurse, not by "Dr." */
export function authorLabel(documentType: string): MessageKey {
  return AUTHOR_LABELS[documentType] ?? "patientPortal.author.other";
}

const HEADING = "border-b border-border pb-1 text-sm font-semibold uppercase text-primary";

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const shown = String(value).trim();
  return shown === "" ? null : shown;
}

/**
 * The document exactly as recorded. A field the hospital left empty is shown as
 * not recorded. This page used to fill such gaps with sample text ("Normal",
 * "5 days", "managed conservatively"), which reads as the patient's own record.
 */
export function PortalDocumentBody({ document }: { document: PortalDocumentDetail }) {
  const { t } = useLocale();
  const content = document.content;
  const missing = t("patientPortal.documents.notRecorded");
  const day = (value: unknown) => (text(value) ? formatDate(String(value)) : missing);

  const field = (label: MessageKey, value: string) => (
    <div>
      <span className="block text-muted-foreground">{t(label)}</span>
      <span className="font-semibold">{value}</span>
    </div>
  );
  const block = (label: MessageKey, value: unknown) => (
    <div>
      <span className="block font-semibold">{t(label)}</span>
      <p className="mt-1 whitespace-pre-wrap text-foreground">{text(value) ?? missing}</p>
    </div>
  );

  switch (document.document_type) {
    case "prescription": {
      const items = Array.isArray(content.items) ? (content.items as Record<string, unknown>[]) : [];
      return (
        <div className="space-y-3 text-xs">
          <h4 className={HEADING}>{t("patientPortal.ui.prescribedMedicationsRx")}</h4>
          <table className="print-table w-full text-left">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                <th className="p-2">#</th>
                <th className="p-2">{t("patientPortal.ui.medicineGeneric")}</th>
                <th className="p-2">{t("patientPortal.ui.doseRoute")}</th>
                <th className="p-2">{t("doctor.ui.frequency")}</th>
                <th className="p-2">{t("doctor.ui.duration")}</th>
                <th className="p-2">{t("doctor.ui.instructions")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, index) => (
                <tr key={index} className="border-b border-border">
                  <td className="p-2 font-medium">{index + 1}</td>
                  <td className="p-2 font-semibold">
                    {text(item.medicine_name) ?? missing}
                    {item.status === "stopped" ? ` (${t("patientPortal.ui.stopped")})` : ""}
                  </td>
                  <td className="p-2">{[text(item.dosage), routeLabel(text(item.route) ?? "")].filter(Boolean).join(" · ") || "—"}</td>
                  <td className="p-2">{frequencyLabel(text(item.frequency) ?? "—")}</td>
                  <td className="p-2">
                    {text(item.duration_days) ? t("patientPortal.ui.valueDays", { value: String(item.duration_days) }) : "—"}
                  </td>
                  <td className="p-2">{text(item.instructions) ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {text(content.notes) ? block("patientPortal.ui.doctorSAdviceNotes", content.notes) : null}
        </div>
      );
    }

    case "lab_report":
      return (
        <div className="space-y-3 text-xs">
          <h4 className={HEADING}>{text(content.test_name) ?? document.title}</h4>
          <ResultRowsTable rows={Array.isArray(content.rows) ? (content.rows as ResultRow[]) : []} />
          {text(content.remarks) ? block("patientPortal.ui.labRemarks", content.remarks) : null}
        </div>
      );

    case "radiology":
      return (
        <div className="space-y-3 text-xs">
          <h4 className={HEADING}>{t("patientPortal.ui.imagingModalityFindings")}</h4>
          {field("patientPortal.ui.modalityStudy", [text(content.modality)?.toUpperCase(), text(content.scan_type)].filter(Boolean).join(" · ") || missing)}
          {block("patientPortal.ui.findings", content.findings)}
          {block("patientPortal.ui.impression", content.impression)}
        </div>
      );

    case "discharge_summary":
      return (
        <div className="space-y-3 text-xs">
          <h4 className={HEADING}>{t("patientPortal.ui.inpatientStayDischargeSummary")}</h4>
          <div className="grid grid-cols-2 gap-3">
            {field("patientPortal.ui.admissionDate", text(content.admitted_at) ? formatDateTime(String(content.admitted_at)) : missing)}
            {field("patientPortal.ui.dischargeDate", text(content.discharged_at) ? formatDateTime(String(content.discharged_at)) : missing)}
            {field("patientPortal.ui.dischargeType", text(content.discharge_type)?.replaceAll("_", " ") ?? missing)}
            {field("patientPortal.ui.followUpDate", day(content.follow_up_date))}
          </div>
          {text(content.reason) ? block("patientPortal.ui.admissionReason", content.reason) : null}
          {block("patientPortal.ui.summary", content.discharge_summary)}
        </div>
      );

    case "vaccine":
      return (
        <div className="space-y-3 text-xs">
          <h4 className={HEADING}>{t("patientPortal.ui.immunizationCertificate")}</h4>
          <div className="grid grid-cols-2 gap-3 rounded border border-border p-3">
            {field("immunization.col.vaccineName", text(content.vaccine_name) ?? missing)}
            {field("patientPortal.ui.doseSequence", text(content.dose_number) ? t("patientPortal.ui.doseValue", { value: String(content.dose_number) }) : missing)}
            {field("patientPortal.ui.batchLotNumber", text(content.batch_number) ?? missing)}
            {field("patientPortal.ui.manufacturer", text(content.manufacturer) ?? missing)}
            {field("patientPortal.ui.routeSite", [text(content.route), text(content.site)].filter(Boolean).join(" · ") || missing)}
            {field("patientPortal.ui.batchExpiry", day(content.expiry_date))}
          </div>
        </div>
      );

    default:
      return <p className="text-xs">{document.summary}</p>;
  }
}
