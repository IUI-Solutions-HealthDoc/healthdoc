/**
 * Prescribing.
 *
 * Retired from fixtures (P1.1). The allergy check used to be reimplemented in
 * this file — it filtered the allergy list in the browser and blocked on
 * `severity === "anaphylaxis"` while the server blocks on `is_absolute`. Those
 * two agree (is_absolute is a derived property returning exactly that
 * comparison), so nothing was wrong on screen; it was one safety rule stated
 * twice, in two languages, free to drift.
 *
 * It now calls GET /allergies/patients/{id}/check, which runs the same
 * app/allergies/service.check_prescription_item that decides the write. The
 * warning a clinician sees and the 409 that stops the save are now the same
 * verdict from the same matcher.
 *
 * Drug-drug interaction checking remains out of scope (schema v3.14: "ruled out
 * of scope pending a licensed database"). No homemade interaction table — a
 * partial one is more dangerous than none, because it reads as authoritative.
 */
import { api, newIdempotencyKey } from "@/lib/api";
import type {
  AllergyAlert,
  AlternativeMatchReason,
  CreatePrescriptionInput,
  Medicine,
  MedicineAlternative,
  MedicineForm,
} from "../types";

export interface SavedPrescriptionItem {
  id: string;
  prescription_id: string;
  medicine_item_id: string | null;
  medicine_name: string;
  dosage: string | null;
  frequency: string | null;
  duration_days: number | null;
  route: string | null;
  instructions: string | null;
  status: string;
  priority: string;
  stopped_at?: string | null;
  stopped_by_name?: string | null;
  stop_reason?: string | null;
}

export interface SavedPrescription {
  id: string;
  encounter_id: string;
  patient_id: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
  items: SavedPrescriptionItem[];
  interaction_warnings?: string[];
  /** The signed-in person may stop its medicines. */
  can_stop?: boolean;
}

/** `prescriptions` with one medicine replaced by its newer state. */
export function withItem(prescriptions: SavedPrescription[], next: SavedPrescriptionItem): SavedPrescription[] {
  return prescriptions.map((rx) => ({
    ...rx, items: rx.items.map((item) => (item.id === next.id ? next : item)),
  }));
}

interface MedicineSearchWireItem {
  item_id: string;
  name: string;
  generic_name: string | null;
  ingredient_code: string | null;
  strength: string | null;
  form: string | null;
  is_controlled_drug: boolean;
  reorder_level?: string | number | null;
  total_available_quantity?: string | number | null;
  batches?: Array<{
    batch_id: string;
    batch_number: string;
    expiry_date: string;
    quantity: string;
  }>;
}

interface MedicineSearchResponse {
  items: MedicineSearchWireItem[];
}

interface MedicineAlternativesResponse {
  source_item_id: string;
  items: Array<MedicineSearchWireItem & { match_reason: AlternativeMatchReason }>;
}

function parseStockDecimal(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapWireMedicine(item: MedicineSearchWireItem): Medicine {
  return {
    id: item.item_id,
    name: item.name,
    generic_name: item.generic_name ?? undefined,
    ingredient_code: item.ingredient_code ?? undefined,
    strength: item.strength ?? undefined,
    form: (item.form ?? "other") as MedicineForm,
    is_controlled_drug: item.is_controlled_drug,
    available_quantity: parseStockDecimal(item.total_available_quantity),
    reorder_level: parseStockDecimal(item.reorder_level),
    nearest_expiry: item.batches?.[0]?.expiry_date,
  };
}

/**
 * GET /pharmacy/medicines/search — prescribable medicines with live facility stock.
 *
 * Returns non-expired stock on hand (FEFO-ordered server-side) alongside each
 * catalogue entry so the prescribing screen shows live availability immediately.
 * An empty query lists the first page of the facility catalogue.
 */
export async function searchMedicines(
  query: string,
  options?: { inStockOnly?: boolean; limit?: number },
): Promise<Medicine[]> {
  const params = new URLSearchParams({ q: query.trim() });
  if (options?.inStockOnly) params.set("in_stock_only", "true");
  if (options?.limit !== undefined) params.set("limit", String(options.limit));

  const response = await api<MedicineSearchResponse>(
    `/pharmacy/medicines/search?${params.toString()}`,
  );

  return response.items.map(mapWireMedicine);
}

/**
 * GET /pharmacy/medicines/{item_id}/alternatives — in-stock alternatives at this
 * facility sharing the same active ingredient or ATC therapeutic class.
 */
export async function getMedicineAlternatives(
  itemId: string,
  limit = 10,
): Promise<MedicineAlternative[]> {
  const response = await api<MedicineAlternativesResponse>(
    `/pharmacy/medicines/${encodeURIComponent(itemId)}/alternatives?limit=${limit}`,
  );
  return response.items.map((item) => ({
    ...mapWireMedicine(item),
    match_reason: item.match_reason,
  }));
}

/**
 * Check one item against the patient's active allergies.
 *
 * Three rules, all load-bearing, and all now enforced server-side:
 *  1. Match on ingredient_code, never the stock item — two brands of the same
 *     ingredient must both trip the allergy.
 *  2. No ingredient_code is "unknown", not "clear". The endpoint returns
 *     `uncheckable` so the clinician is told the check did not run, rather
 *     than being reassured it passed.
 *  3. Anaphylaxis is absolute. Not a warning, and not overridable by any role.
 *
 * Returns null only for a genuine "clear" — a checked item with no match.
 */
export async function checkAllergies(
  patientId: string,
  medicineName: string,
  ingredientCode?: string,
): Promise<AllergyAlert | null> {
  const params = new URLSearchParams({ medicine_name: medicineName });
  if (ingredientCode) params.set("ingredient_code", ingredientCode);

  const verdict = await api<{
    kind: "clear" | "block" | "override_required" | "uncheckable";
    medicine_name: string;
    allergy: AllergyAlert["allergy"] | null;
    message: string;
  }>(`/allergies/patients/${patientId}/check?${params.toString()}`);

  if (verdict.kind === "clear") return null;

  return {
    kind: verdict.kind,
    medicine_name: verdict.medicine_name || medicineName,
    allergy: verdict.allergy ?? undefined,
    message: verdict.message,
  };
}

/**
 * POST /orders/prescriptions — header and items in one call.
 *
 * The allergy gate runs again here, server-side, and returns 409
 * `allergy_conflict` if the pre-check above was ignored or the register changed
 * between the two calls. The pre-check is a courtesy; this is the enforcement.
 */
export async function createPrescription(
  input: CreatePrescriptionInput,
  idempotencyKey?: string,
): Promise<SavedPrescription> {
  return api<SavedPrescription>("/orders/prescriptions", {
    method: "POST",
    body: JSON.stringify(input),
    idempotencyKey: idempotencyKey ?? newIdempotencyKey(),
  });
}

export async function listPrescriptions(
  encounterId: string,
): Promise<SavedPrescription[]> {
  const response = await api<{ items: SavedPrescription[] }>(
    `/orders/prescriptions?encounter_id=${encodeURIComponent(encounterId)}`,
  );
  return response.items ?? [];
}
