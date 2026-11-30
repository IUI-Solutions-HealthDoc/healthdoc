/**
 * Diagnostics (0106): the hospital's test list and the register of every
 * pathology test and imaging study ordered. Prices are decimal strings on the
 * wire, never floats. Writes carry an Idempotency-Key.
 */
import { api, newIdempotencyKey } from "@/lib/api";

export const DIAGNOSTIC_CATEGORIES = ["pathology", "radiology"] as const;
export type DiagnosticCategory = (typeof DIAGNOSTIC_CATEGORIES)[number];
export const RADIOLOGY_MODALITIES = ["xray", "usg", "ct", "mri", "mammo"] as const;
export type RadiologyModality = (typeof RADIOLOGY_MODALITIES)[number];
export const PROCESSING_SITES = ["in_house", "outsourced"] as const;
export type ProcessingSite = (typeof PROCESSING_SITES)[number];

export interface DiagnosticTest {
  id: string;
  code: string;
  name: string;
  category: DiagnosticCategory;
  modality: RadiologyModality | null;
  sample_type: string | null;
  processing: ProcessingSite;
  partner_lab: string | null;
  turnaround_hours: number | null;
  price: string | null;
  is_active: boolean;
}

export interface DiagnosticTestDraft {
  code: string;
  name: string;
  category: DiagnosticCategory;
  modality?: RadiologyModality | null;
  sample_type?: string | null;
  processing: ProcessingSite;
  partner_lab?: string | null;
  turnaround_hours?: number | null;
  price?: string | null;
}

export type DiagnosticTestChanges = Partial<
  Pick<DiagnosticTest, "name" | "sample_type" | "processing" | "partner_lab" | "turnaround_hours" | "price" | "is_active">
>;

export interface RegisterItem {
  item_id: string;
  category: DiagnosticCategory;
  test_name: string;
  modality: string | null;
  accession_number: string;
  status: string;
  processing: ProcessingSite;
  partner_lab: string | null;
  priority: string;
  ordered_at: string;
  ordered_by_name: string | null;
  patient_id: string;
  patient_name: string | null;
  patient_uhid: string | null;
}

export interface DiagnosticRegister {
  date_from: string;
  date_to: string;
  summary: {
    total: number;
    in_house: number;
    outsourced: number;
    pending: number;
    completed: number;
    by_category: Record<string, number>;
    by_modality: Record<string, number>;
    by_partner: Record<string, number>;
  };
  items: RegisterItem[];
  truncated: boolean;
}

export function listDiagnosticTests(category?: DiagnosticCategory, includeInactive = false): Promise<DiagnosticTest[]> {
  const params = new URLSearchParams();
  if (category) params.set("category", category);
  if (includeInactive) params.set("include_inactive", "true");
  return api<DiagnosticTest[]>(`/diagnostics/tests?${params.toString()}`);
}

export function createDiagnosticTest(draft: DiagnosticTestDraft): Promise<DiagnosticTest> {
  return api<DiagnosticTest>("/diagnostics/tests", {
    method: "POST",
    body: JSON.stringify(draft),
    idempotencyKey: newIdempotencyKey(),
  });
}

export function updateDiagnosticTest(id: string, changes: DiagnosticTestChanges): Promise<DiagnosticTest> {
  return api<DiagnosticTest>(`/diagnostics/tests/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(changes),
  });
}

export function getDiagnosticRegister(params: {
  dateFrom: string;
  dateTo: string;
  category?: DiagnosticCategory | "";
  processing?: ProcessingSite | "";
}): Promise<DiagnosticRegister> {
  const query = new URLSearchParams({ date_from: params.dateFrom, date_to: params.dateTo });
  if (params.category) query.set("category", params.category);
  if (params.processing) query.set("processing", params.processing);
  return api<DiagnosticRegister>(`/diagnostics/register?${query.toString()}`);
}
