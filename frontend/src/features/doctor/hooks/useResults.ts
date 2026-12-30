"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { toast } from "@/components/ui/toast";
import { getUserFacingError } from "@/lib/api";
import type { LabCorrection } from "@/features/lab/types";
import { useLocale } from "@/lib/i18n";
import {
  createDoctorReview,
  getLabResults,
  getRadiologyReports,
  getReviewsForItem,
  listResultsWorklist,
  updateDoctorReview,
  type ResultsPage,
  type ResultsView,
} from "../api";
import type {
  DoctorReview,
  DoctorReviewStatus,
  LabResult,
  RadiologyReport,
  ResultWorklistItem,
} from "../types";

const NO_COUNTS: ResultsPage["counts"] = { total: 0, unread: 0, critical: 0 };

/**
 * Owns the results worklist and the currently opened result.
 *
 * A selected item loads every version (corrections are new rows, never edits)
 * and the viewer defaults to the current one. Sign-off is a doctor_reviews row
 * against the encounter — the result itself is never written to.
 */
export function useResults() {
  const { t } = useLocale();
  const [items, setItems] = useState<ResultWorklistItem[]>([]);
  const [counts, setCounts] = useState(NO_COUNTS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setView] = useState<ResultsView>("all");
  /** What is typed, and what the list was last asked for. */
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [rowsPerPage, setPageSize] = useState(25);

  const [selected, setSelected] = useState<ResultWorklistItem | null>(null);
  const [labVersions, setLabVersions] = useState<LabResult[]>([]);
  const [radVersions, setRadVersions] = useState<RadiologyReport[]>([]);
  const [pendingCorrection, setPendingCorrection] = useState<LabCorrection | null>(null);
  const [viewingVersion, setViewingVersion] = useState<number | null>(null);
  const [reviews, setReviews] = useState<DoctorReview[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [signing, setSigning] = useState(false);

  // Typing is one search, not one request per letter.
  useEffect(() => {
    const timer = setTimeout(() => {
      const next = searchText.trim();
      if (next === search) return;
      setSearch(next);
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchText, search]);

  // Only the newest request may fill the list: a slow reply for the last
  // search must not replace the one now on screen.
  const listing = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++listing.current;
    setLoading(true);
    try {
      const result = await listResultsWorklist({ view: filter, search, limit: rowsPerPage, offset: page * rowsPerPage });
      if (request !== listing.current) return;
      setItems(result.items);
      setCounts(result.counts);
      setError(null);
      // The last row of the last page was signed off: step back to a page that exists.
      const total = result.counts[filter === "all" ? "total" : filter];
      if (page > 0 && page * rowsPerPage >= total) setPage(Math.max(0, Math.ceil(total / rowsPerPage) - 1));
    } catch (e) {
      if (request !== listing.current) return;
      setItems([]);
      setError(getUserFacingError(e, t("doctor.toast.loadResultsFailed")));
    } finally {
      if (request === listing.current) setLoading(false);
    }
  }, [filter, search, page, rowsPerPage, t]);

  useEffect(() => {
    const requests = listing;
    void refresh();
    return () => { requests.current++; };
  }, [refresh]);

  const setFilter = useCallback((view: ResultsView) => { setView(view); setPage(0); }, []);
  const setRowsPerPage = useCallback((size: number) => { setPageSize(size); setPage(0); }, []);

  // Which opening of a result a reply belongs to. A slow reply for the
  // previous patient must never fill the panel of the one now open.
  const opening = useRef(0);

  const close = useCallback(() => {
    opening.current++;
    setSelected(null);
  }, []);

  const select = useCallback(async (item: ResultWorklistItem) => {
    const request = ++opening.current;
    const isOpen = () => request === opening.current;
    setSelected(item);
    setLabVersions([]);
    setRadVersions([]);
    setPendingCorrection(null);
    setReviews([]);
    setViewingVersion(null);
    setDetailLoading(false);
    if (!item.result_status) return; // nothing reported yet

    setDetailLoading(true);
    try {
      if (item.order_type === "lab") {
        // An entry the lab took back before release was never a result.
        const history = await getLabResults(item.id);
        const rows = history.items.filter((r) => r.is_current || r.status !== "preliminary");
        if (!isOpen()) return;
        setPendingCorrection(history.pending_correction ?? null);
        setLabVersions(rows);
        setViewingVersion((rows.find((r) => r.is_current) ?? rows[0])?.version ?? null);
      } else {
        const rows = await getRadiologyReports(item.id);
        if (!isOpen()) return;
        setRadVersions(rows);
        setViewingVersion((rows.find((r) => r.is_current) ?? rows[0])?.version ?? null);
      }
      const itemReviews = await getReviewsForItem(item.encounter_id, item.id, item.order_type);
      if (isOpen()) setReviews(itemReviews);
    } catch (e) {
      if (isOpen()) toast.error(e instanceof Error ? e.message : t("doctor.toast.loadResultFailed"));
    } finally {
      if (isOpen()) setDetailLoading(false);
    }
  }, [t]);

  const labResult = useMemo(
    () => labVersions.find((r) => r.version === viewingVersion) ?? null,
    [labVersions, viewingVersion],
  );
  const radReport = useMemo(
    () => radVersions.find((r) => r.version === viewingVersion) ?? null,
    [radVersions, viewingVersion],
  );

  /** You may only review the current version — never a superseded one. */
  const currentVersion = useMemo(() => {
    const current = labVersions.find((r) => r.is_current) ?? radVersions.find((r) => r.is_current);
    return current?.version ?? null;
  }, [labVersions, radVersions]);

  const viewingIsCurrent = viewingVersion !== null && viewingVersion === currentVersion;
  const review = reviews[0] ?? null;
  const reviewStatus: DoctorReviewStatus | null = review?.status ?? null;

  /**
   * Advance the review. `pending` is created on first touch, then the doctor
   * moves it to `reviewed` (seen, not final) or `signed_off` (done).
   */
  const advance = useCallback(
    async (status: Exclude<DoctorReviewStatus, "pending">, notes?: string) => {
      if (!selected) return;
      const request = opening.current;
      setSigning(true);
      try {
        // The encounter the order was placed in, from the worklist row —
        // not a fixed mock id. A review filed against the wrong encounter is
        // attached to the wrong consultation in the record.
        const existing = review ?? (await createDoctorReview(selected.encounter_id, {
          lab_order_item_id: selected.order_type === "lab" ? selected.id : undefined,
          radiology_order_item_id: selected.order_type === "radiology" ? selected.id : undefined,
          notes,
        }));
        // The server moves a review one step at a time (pending -> reviewed
        // -> signed_off) and answers 409 to a skip. Signing off a result the
        // doctor has open records the review step first.
        const base = status === "signed_off" && existing.status === "pending"
          ? await updateDoctorReview(existing.id, { status: "reviewed" })
          : existing;
        const updated = await updateDoctorReview(base.id, { status, notes });
        if (request === opening.current) setReviews([updated]);
        setSelected((prev) => (prev?.id === selected.id ? { ...prev, review_status: status } : prev));
        // No localOnly() suffix: this write really persists now. Keeping it
        // would be a stale reassurance in the other direction — telling a
        // clinician a sign-off did NOT save when it did.
        toast.success(
          status === "signed_off" ? t("doctor.toast.resultSignedOff") : t("doctor.toast.markedReviewed"),
        );
        void refresh();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : t("doctor.toast.updateReviewFailed"));
      } finally {
        setSigning(false);
      }
    },
    [review, selected, refresh, t],
  );

  return {
    items,
    counts,
    total: counts[filter === "all" ? "total" : filter],
    loading,
    error,
    refresh,
    filter,
    setFilter,
    searchText,
    setSearchText,
    /** The list on screen is narrowed by a search. */
    searching: search !== "",
    page,
    setPage,
    rowsPerPage,
    setRowsPerPage,
    selected,
    select,
    close,
    detailLoading,
    labResult,
    radReport,
    labVersions,
    radVersions,
    pendingCorrection,
    viewingVersion,
    setViewingVersion,
    viewingIsCurrent,
    review,
    reviewStatus,
    signing,
    advance,
  };
}
