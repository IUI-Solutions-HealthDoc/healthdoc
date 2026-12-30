import { api, newIdempotencyKey } from "@/lib/api";

import type { AddVitalsSchema } from "@/features/nurse/components/AddVitalsForm/validation";
import type { AddPatientMovementSchema } from "@/components/AddPatientMovementForm/validation";
import type { AddHandoverSchema } from "@/features/nurse/components/AddHandoverForm/validation";
import type { AddIntakeOutputSchema } from "@/features/nurse/components/AddIntakeOutputForm/validation";
import type { AddProcedureAssistanceSchema } from "@/features/nurse/components/AddProcedureAssistanceForm/validation";
import type { AddNursingNoteSchema } from "@/features/nurse/components/AddNursingNoteForm/validation";
import type { VitalRecord } from "@/components/VitalsTimeline/VitalsTimeline.types";
import type { HandoverNote } from "@/features/nurse/components/HandoverNotes/HandoverNotes.types";
import type { HandoverRecipientOption } from "@/features/nurse/types";
import type { MedicationRecord } from "@/components/tables/EMARTable/EMARTable.types";
import type { DischargeSummary } from "@/features/ipd/api/ipd";
import type {
  AdmissionTransferResult,
  ClinicalIncident,
  ClinicalIncidentStatus,
  FluidBalance,
  IntakeOutputRecord,
  NursingTask,
  ReportIncidentPayload,
  Vitals,
} from "../types";
import { translate } from "@/lib/i18n";

export type {
  AdmissionTransferResult,
  ClinicalIncident,
  FluidBalance,
  IntakeOutputRecord,
  NursingHandoverNote,
  NursingTask,
  ReportIncidentPayload,
  Vitals,
} from "../types";

export class UnsupportedWorkflowError extends Error {
  constructor(workflow: string) {
    super(translate("nurse.msg.workflowIsNotAvailableYet", undefined, { workflow }));
    this.name = "UnsupportedWorkflowError";
  }
}

export type NursingTaskFilters = {
  patientId?: string;
  wardId?: string;
  orderType?: string;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  offset?: number;
};

export async function getNursingTasks(filters?: string | NursingTaskFilters) {
  const params = new URLSearchParams();
  if (typeof filters === "string") {
    if (filters) params.set("patient_id", filters);
  } else if (filters) {
    if (filters.patientId) params.set("patient_id", filters.patientId);
    if (filters.wardId) params.set("ward_id", filters.wardId);
    if (filters.orderType) params.set("order_type", filters.orderType);
    if (filters.dateFrom) params.set("date_from", filters.dateFrom);
    if (filters.dateTo) params.set("date_to", filters.dateTo);
    if (filters.limit !== undefined) params.set("limit", String(filters.limit));
    if (filters.offset !== undefined) params.set("offset", String(filters.offset));
  }
  const qs = params.toString();
  return api<NursingTask[]>(qs ? `/nursing/tasks?${qs}` : "/nursing/tasks");
}

export async function getPatientVitals(patientId: string) {
  return api<VitalRecord[]>(`/nursing/patients/${patientId}/vitals`);
}

export async function getAdmissionFluidBalance(admissionId: string) {
  return api<FluidBalance>(`/nursing/admissions/${admissionId}/fluid-balance`);
}

export async function getAdmissionMedicationAdministrations(admissionId: string) {
  return api<MedicationRecord[]>(
    `/nursing/admissions/${admissionId}/medication-administrations`,
  );
}

export async function getAdmissionHandoverNotes(admissionId: string) {
  const page = await api<{ items: HandoverNote[] }>(
    `/nursing/admissions/${admissionId}/handover-notes`,
  );
  return page.items;
}

export async function getAdmissionSummary(admissionId: string) {
  return api<DischargeSummary>(`/admissions/${admissionId}/discharge-summary`);
}

export async function listIncidents(filters?: {
  patientId?: string;
  status?: string;
}) {
  const params = new URLSearchParams();
  if (filters?.patientId) params.set("patient_id", filters.patientId);
  if (filters?.status) params.set("status", filters.status);
  const qs = params.toString();
  return api<ClinicalIncident[]>(
    qs ? `/nursing/incidents?${qs}` : "/nursing/incidents",
  );
}

export async function acceptNursingTask(orderId: string) {
  return api<NursingTask>(`/nursing/tasks/${orderId}/accept`, {
    method: "POST",
    idempotencyKey: newIdempotencyKey(),
  });
}

export async function completeNursingTask(orderId: string, note?: string) {
  return api<NursingTask>(`/nursing/tasks/${orderId}/complete`, {
    method: "POST",
    body: JSON.stringify({ note: note ?? null }),
    idempotencyKey: newIdempotencyKey(),
  });
}

export async function addVitals(data: AddVitalsSchema) {
  return api<Vitals>("/nursing/vitals", {
    method: "POST",
    body: JSON.stringify(data),
    idempotencyKey: newIdempotencyKey(),
  });
}

export async function addHandover(data: AddHandoverSchema) {
  return api<HandoverNote>("/nursing/handover-notes", {
    method: "POST",
    body: JSON.stringify(data),
    idempotencyKey: newIdempotencyKey(),
  });
}

/**
 * Colleagues this nurse can hand over to.
 *
 * Not `GET /users`: that route is gated `admin`, which is why the handover
 * form previously had nobody to list and asked for a pasted user UUID.
 */
export async function listHandoverCandidates(search: string) {
  const params = new URLSearchParams();
  if (search.trim()) params.set("search", search.trim());
  const page = await api<{
    items: { id: string; full_name: string; designation: string | null }[];
  }>(`/nursing/handover-candidates?${params.toString()}`);
  // Mapped to the picker's shape here rather than widening the component's
  // contract to the wire's.
  return page.items.map<HandoverRecipientOption>((candidate) => ({
    value: candidate.id,
    label: candidate.designation
      ? `${candidate.full_name} · ${candidate.designation}`
      : candidate.full_name,
  }));
}

export async function reportIncident(data: ReportIncidentPayload) {
  return api<ClinicalIncident>("/nursing/incidents", {
    method: "POST",
    body: JSON.stringify(data),
    idempotencyKey: newIdempotencyKey(),
  });
}

export async function reviewIncident(
  incidentId: string,
  data: { status: ClinicalIncidentStatus; root_cause: string | null; corrective_action: string | null },
) {
  return api<ClinicalIncident>(`/nursing/incidents/${incidentId}/review`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function addIntakeOutput(data: AddIntakeOutputSchema) {
  return api<IntakeOutputRecord>("/nursing/intake-output", {
    method: "POST",
    body: JSON.stringify(data),
    idempotencyKey: newIdempotencyKey(),
  });
}

export async function addPatientMovement(data: AddPatientMovementSchema) {
  return api<AdmissionTransferResult>(
    `/admissions/${data.admission_id}/transfer`,
    {
      method: "POST",
      body: JSON.stringify({
        to_ward_id: data.to_ward_id,
        to_bed_id: data.to_bed_id,
        reason: data.reason ?? null,
      }),
      idempotencyKey: newIdempotencyKey(),
    },
  );
}

export async function addProcedureAssistance(data: AddProcedureAssistanceSchema) {
  void data;
  throw new UnsupportedWorkflowError(translate("nurse.msg.procedureAssistanceEntry"));
}

export async function addNursingNote(data: AddNursingNoteSchema) {
  void data;
  throw new UnsupportedWorkflowError(translate("nurse.msg.nursingNoteEntry"));
}
