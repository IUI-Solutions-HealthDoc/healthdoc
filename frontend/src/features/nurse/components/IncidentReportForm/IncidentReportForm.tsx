import { useState } from "react";
import { toast } from "@/components/ui/toast";
import { useLocale, translate } from "@/lib/i18n";
import { reportIncident } from "@/features/nurse/api/nursing";
import { INCIDENT_TYPES, SEVERITIES } from "./constants";
import { IncidentType, IncidentSeverity, IncidentReportFormProps } from "./IncidentReportForm.types";

/** datetime-local's own format, in this machine's time zone. */
function localNowMinute(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

export default function IncidentReportForm({
  patientId,
  admissionId,
  departmentId,
  wardId,
  onSuccess,
}: IncidentReportFormProps) {
  const { t } = useLocale();
  const [incidentType, setIncidentType] = useState<IncidentType | "">("");
  const [severity, setSeverity] = useState<IncidentSeverity | "">("");
  const [occurredAt, setOccurredAt] = useState("");
  const [description, setDescription] = useState("");
  const [immediateAction, setImmediateAction] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reportedRef, setReportedRef] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setReportedRef(null);

    if (!incidentType || !severity || !occurredAt || !description.trim() || !immediateAction.trim()) {
      setError(translate("nurse.msg.pleaseFillAllRequiredFields"));
      return;
    }
    // Reported after it happened: the server refuses a future time, and used
    // to answer 500 for it (QA 12 Oct 2026).
    if (new Date(occurredAt).getTime() > Date.now() + 5 * 60_000) {
      setError(translate("nurse.msg.theTimeTheIncidentOccurredCannot"));
      return;
    }

    setSubmitting(true);
    try {
      const created = await reportIncident({
        incident_type: incidentType,
        severity,
        occurred_at: new Date(occurredAt).toISOString(),
        description: description.trim(),
        immediate_action: immediateAction.trim(),
        patient_id: patientId ?? null,
        admission_id: admissionId ?? null,
        department_id: departmentId ?? null,
        ward_id: wardId ?? null,
      });
      const ref = created?.id ? `INC-${created.id.slice(0, 8).toUpperCase()}` : null;
      setReportedRef(ref ?? "");
      toast.success(
        ref
          ? t("nurse.ui.incidentReportedWithRef", { ref })
          : t("nurse.ui.incidentReportedSuccessfully"),
      );
      setIncidentType("");
      setSeverity("");
      setOccurredAt("");
      setDescription("");
      setImmediateAction("");
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("nurse.incident.errFile"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="surface-card space-y-4 p-6">
      <h2 className="text-lg font-semibold">{t("nurse.ui.reportAClinicalIncident")}</h2>
      <p className="text-sm text-muted-foreground">{t("nurse.ui.nabhDhsRegisterClinicalIncidentsPatient")}</p>

      {reportedRef !== null && (
        <p role="status" className="rounded bg-green-50 p-2 text-sm text-green-700">
          {reportedRef
            ? t("nurse.ui.incidentReportedWithRef", { ref: reportedRef })
            : t("nurse.ui.incidentReportedSuccessfully")}
        </p>
      )}
      {error && (
        <p className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>
      )}

      <div>
        <label className="mb-1 block text-sm font-medium">{t("nurse.ui.incidentType")}</label>
        <select
          value={incidentType}
          onChange={(e) => setIncidentType(e.target.value as IncidentType)}
          className="w-full rounded border border-border p-2 text-sm"
          required
        >
          <option value="">{t("nurse.ui.selectType")}</option>
          {INCIDENT_TYPES.map((t) => (
            <option key={t.value} value={t.value}>{t.label}</option>
          ))}
        </select>
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium">{t("nurse.ui.severity")}</label>
        <select
          value={severity}
          onChange={(e) => setSeverity(e.target.value as IncidentSeverity)}
          className="w-full rounded border border-border p-2 text-sm"
          required
        >
          <option value="">{t("nurse.ui.selectSeverity")}</option>
          {SEVERITIES.map((s) => (
            <option key={s.value} value={s.value}>{s.label}</option>
          ))}
        </select>
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium">{t("nurse.ui.occurredAt")}</label>
        <input
          type="datetime-local"
          value={occurredAt}
          onChange={(e) => setOccurredAt(e.target.value)}
          max={localNowMinute()}
          className="w-full rounded border border-border p-2 text-sm"
          required
        />
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium">{t("nurse.ui.description")}</label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          className="w-full rounded border border-border p-2 text-sm"
          required
        />
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium">{t("nurse.ui.immediateActionTaken")}</label>
        <textarea
          value={immediateAction}
          onChange={(e) => setImmediateAction(e.target.value)}
          rows={3}
          className="w-full rounded border border-border p-2 text-sm"
          required
        />
      </div>

      <button
        type="submit"
        disabled={submitting}
        className="rounded bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
      >
        {submitting ? t("nurse.incident.submitting") : t("nurse.incident.submitReport")}
      </button>
    </form>
  );
}
