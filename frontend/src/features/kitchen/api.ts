/**
 * Kitchen and diet. Mutations carry an Idempotency-Key: a meal record retried
 * on a flaky ward connection must record one meal, not two.
 */
import { api } from "@/lib/api";

export const DIET_TYPES = [
  "normal", "soft", "liquid", "clear_liquid", "diabetic", "renal", "low_salt", "low_fat",
  "high_protein", "semi_solid", "tube_feed", "npo", "other",
] as const;
export type DietType = (typeof DIET_TYPES)[number];

export const MEALS = ["early_morning", "breakfast", "mid_morning", "lunch", "evening_snack", "dinner", "bedtime"] as const;
export type Meal = (typeof MEALS)[number];

export const MEAL_STATUSES = ["served", "refused", "not_served"] as const;
export type MealStatus = (typeof MEAL_STATUSES)[number];

export interface DietOrder {
  id: string;
  admission_id: string;
  diet_type: DietType;
  instructions: string | null;
  food_allergies: string | null;
  status: "active" | "stopped";
  starts_at: string;
  stopped_at: string | null;
  stop_reason: string | null;
}

export interface DietHistoryEntry extends DietOrder {
  ordered_by_name: string | null;
  stopped_by_name: string | null;
}

export interface MealRecord {
  id: string;
  admission_id: string;
  diet_order_id: string | null;
  service_date: string;
  meal: Meal;
  status: MealStatus;
  notes: string | null;
  recorded_at: string;
}

export interface MealHistoryEntry extends MealRecord {
  recorded_by_name: string | null;
  /** What the record first said, when it was corrected; the rest is the latest correction. */
  corrected_from: MealStatus | null;
  corrected_at: string | null;
  corrected_by_name: string | null;
  correction_reason: string | null;
}

export interface PatientAllergy {
  substance_text: string;
  allergen_type: string;
  severity: string;
}

export interface BoardRow {
  admission_id: string;
  ward_id: string;
  ward_name: string;
  bed_number: string;
  patient_name: string | null;
  uhid: string | null;
  admitted_at: string;
  diet: DietOrder | null;
  meals: MealRecord[];
  /** Meals refused, not served or corrected since admission. */
  stay: { refused: number; not_served: number; corrected: number };
  recorded_allergies?: PatientAllergy[];
}

export interface WardTally {
  ward_id: string;
  ward_name: string;
  total_patients: number;
  no_order_count: number;
  npo_count: number;
  diet_counts: Record<string, number>;
}

export interface KitchenBoard {
  service_date: string;
  meals: Meal[];
  rows: BoardRow[];
  diet_tally?: Record<string, number>;
  ward_tally?: WardTally[];
}

export interface ProductionSheet {
  service_date: string;
  total_patients: number;
  no_order_count: number;
  npo_count: number;
  diet_tally: Record<string, number>;
  ward_tally: WardTally[];
  rows: BoardRow[];
}

export interface BulkMealResult {
  recorded: number;
  skipped_npo: number;
  already_recorded: number;
}

export function getKitchenBoard(date: string, wardId: string | null): Promise<KitchenBoard> {
  const params = new URLSearchParams({ date });
  if (wardId) params.set("ward_id", wardId);
  return api<KitchenBoard>(`/dietary/board?${params.toString()}`);
}

export function getProductionSheet(date: string, wardId: string | null): Promise<ProductionSheet> {
  const params = new URLSearchParams({ date });
  if (wardId) params.set("ward_id", wardId);
  return api<ProductionSheet>(`/dietary/production-sheet?${params.toString()}`);
}

export function getDietHistory(admissionId: string): Promise<DietHistoryEntry[]> {
  return api<DietHistoryEntry[]>(`/dietary/admissions/${admissionId}/orders`);
}

export function getMealHistory(admissionId: string): Promise<MealHistoryEntry[]> {
  return api<MealHistoryEntry[]>(`/dietary/admissions/${admissionId}/meals`);
}

export function orderDiet(
  payload: { admission_id: string; diet_type: DietType; instructions: string | null; food_allergies: string | null },
  idempotencyKey: string,
): Promise<DietOrder> {
  return api<DietOrder>("/dietary/orders", { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}

export function stopDiet(orderId: string, reason: string, idempotencyKey: string): Promise<DietOrder> {
  return api<DietOrder>(`/dietary/orders/${orderId}/stop`, { method: "POST", idempotencyKey, body: JSON.stringify({ reason }) });
}

export function recordMeal(
  payload: { admission_id: string; service_date: string; meal: Meal; status: MealStatus; notes: string | null },
  idempotencyKey: string,
): Promise<MealRecord> {
  return api<MealRecord>("/dietary/meals", { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}

export function correctMeal(
  mealId: string,
  payload: { status: MealStatus; notes: string | null; correction_reason: string },
): Promise<MealRecord> {
  return api<MealRecord>(`/dietary/meals/${mealId}`, { method: "PATCH", body: JSON.stringify(payload) });
}

export function bulkRecordMeals(
  payload: { ward_id: string; service_date: string; meal: Meal; notes?: string | null },
  idempotencyKey: string,
): Promise<BulkMealResult> {
  return api<BulkMealResult>("/dietary/meals/bulk", { method: "POST", idempotencyKey, body: JSON.stringify(payload) });
}
