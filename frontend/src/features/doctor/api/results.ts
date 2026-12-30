/**
 * Results review and doctor sign-off.
 *
 * Sign-off is a doctor_reviews row (backend app/encounters) — NOT a column on
 * lab_results/radiology_reports, which are append-only and versioned: writing a
 * review onto them would spawn a false result version.
 */
import { api } from "@/lib/api";
import type { LabCorrection } from "@/features/lab/types";
import type {
  CreateDoctorReviewInput,
  DoctorReview,
  LabResult,
  RadiologyReport,
  ResultWorklistItem,
  UpdateDoctorReviewInput,
} from "../types";

interface LabResultHistory {
  items: LabResult[];
  /** The lab asked to change the released result; it stands until a second person approves. */
  pending_correction?: LabCorrection | null;
}

export type ResultsView = "all" | "unread" | "critical";

export interface ResultsPage {
  items: ResultWorklistItem[];
  /** How many each tab holds for the same search, over every page. */
  counts: { total: number; unread: number; critical: number };
}

/**
 * GET /orders/results-worklist — one page of lab and radiology, ranked together.
 *
 * Ordering is the server's — critical first, then STAT, urgent, routine, then
 * most recently reported, unreported last. Not re-sorted here: the two halves
 * have to rank against each other, over every page.
 *
 * Scope is the caller's own orders (admins see the facility), derived from the
 * token — there is no "all doctors" parameter to pass.
 */
export async function listResultsWorklist(
  { view, search, limit, offset }: { view: ResultsView; search: string; limit: number; offset: number },
): Promise<ResultsPage> {
  const params = new URLSearchParams({ view, limit: String(limit), offset: String(offset) });
  if (search) params.set("q", search);
  return api<ResultsPage>(`/orders/results-worklist?${params}`);
}

/**
 * GET /pathology/order-items/{id}/results/history — all versions, newest first.
 *
 * The path is `/results/history`, not `/results`: POST `/results` files a
 * result and PUT `/results/amend` supersedes one, so the read lives on its own
 * segment. The fixture's comment named the wrong route.
 *
 * Ordering comes from the server. Not re-sorted here — an amendment chain that
 * the browser reorders is a different clinical story than the one the lab filed.
 */
export async function getLabResults(labOrderItemId: string): Promise<LabResultHistory> {
  return api<LabResultHistory>(`/pathology/order-items/${labOrderItemId}/results/history`);
}

/**
 * GET /radiology/order-items/{id}/reports — all versions, newest first.
 *
 * This endpoint did not exist until it was added alongside this change. A
 * radiologist could draft and sign a report; nothing could read one back except
 * the FHIR bundle, which returns only the current version. Pathology had
 * carried the equivalent since #218.
 *
 * Returns an empty array for a scan that has no report yet — "ordered but not
 * reported" is a real state, and distinct from "no such scan" (404).
 */
export async function getRadiologyReports(
  radiologyOrderItemId: string,
): Promise<RadiologyReport[]> {
  const response = await api<{ items: RadiologyReport[] }>(
    `/radiology/order-items/${radiologyOrderItemId}/reports`,
  );
  return response.items;
}

/**
 * GET /encounters/{encounter_id}/reviews, narrowed to one order item.
 *
 * The endpoint returns every review on the encounter — an encounter can carry
 * several, one per result being signed off — so the item filter happens here.
 * encounterId is now a real parameter: it comes from the worklist row, which
 * carries encounter_id. The fixture had no such field, so it filed every
 * review against one hardcoded encounter.
 */
export async function getReviewsForItem(
  encounterId: string,
  itemId: string,
  orderType: "lab" | "radiology",
): Promise<DoctorReview[]> {
  const reviews = await api<DoctorReview[]>(`/encounters/${encounterId}/reviews`);
  const key = orderType === "lab" ? "lab_order_item_id" : "radiology_order_item_id";
  return reviews.filter((r) => r[key] === itemId);
}


/**
 * POST /encounters/{encounter_id}/reviews — opens the review at `pending`.
 *
 * reviewed_by and created_by are set from the token server-side; the fixture
 * used to stamp MOCK_PROVIDER_USER_ID, which would have attributed every
 * sign-off to the same person.
 */
export async function createDoctorReview(
  encounterId: string,
  input: CreateDoctorReviewInput,
): Promise<DoctorReview> {
  return api<DoctorReview>(`/encounters/${encounterId}/reviews`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}


/**
 * PATCH /encounters/reviews/{review_id} — pending -> reviewed -> signed_off.
 *
 * One step at a time; the server returns 409 on a backward or skipped
 * transition, including re-signing an already signed_off review. That check is
 * deliberately not duplicated here — a sign-off is a clinical act and the
 * server owns whether it is allowed.
 */
export async function updateDoctorReview(
  reviewId: string,
  input: UpdateDoctorReviewInput,
): Promise<DoctorReview> {
  return api<DoctorReview>(`/encounters/reviews/${reviewId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}


// syncWorklist() and REVIEW_ENCOUNTER_ID are gone. The worklist row's
// review_status now comes from the server's join on doctor_reviews, so there is
// nothing local to keep in step, and the encounter a review is filed against
// comes from the row itself rather than a fixed mock id.
