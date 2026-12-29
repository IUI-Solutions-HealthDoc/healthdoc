"use client";

/**
 * Stock adjustments — a two-person control, rendered as one.
 *
 * A stock adjustment moves a number without moving any goods. It is therefore
 * the instrument by which shrinkage is concealed: write off what walked out,
 * and the ledger reconciles. The database knows this and enforces separation of
 * duties with FOUR CHECK constraints:
 *
 *   created_by        <> first_approver_id
 *   created_by        <> second_approver_id
 *   first_approver_id <> second_approver_id
 *   status = 'approved' requires second_approver_id
 *
 * Three distinct people before a quantity changes. This screen's job is to make
 * that visible rather than to let someone discover it as a 422 — a control the
 * user only meets as an error is one they will work around.
 *
 * So: the submitter is never offered as first approver, the rule is stated
 * before submission rather than after, and every pending row names who has
 * already signed so the countersigner knows whose judgement they are joining.
 */
import { useCallback, useEffect, useState } from "react";

import { toast } from "@/components/ui/toast";
import { searchMedicines } from "@/features/pharmacy/api";
import type { BatchAvailability, MedicineSearchResult } from "@/features/pharmacy/types";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { ApiError } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/format-quantity";
import { useLocale } from "@/lib/i18n";

import { createAdjustment, decideAdjustment, listAdjustmentCandidates, listAdjustments } from "./api";
import type { AdjustmentListRow, ApproverCandidate } from "./types";

export function AdjustmentWorkspace({ onStockChange }: { onStockChange?: () => void } = {}) {
  const { locale, t } = useLocale();
  const { user } = useCurrentUser();
  const [rows, setRows] = useState<AdjustmentListRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<MedicineSearchResult[]>([]);
  const [item, setItem] = useState<MedicineSearchResult | null>(null);
  const [batch, setBatch] = useState<BatchAvailability | null>(null);
  const [change, setChange] = useState("");
  const [reason, setReason] = useState("");

  const [approverTerm, setApproverTerm] = useState("");
  const [approvers, setApprovers] = useState<ApproverCandidate[]>([]);
  const [approverError, setApproverError] = useState<string | null>(null);
  const [firstApprover, setFirstApprover] = useState<ApproverCandidate | null>(null);

  const reload = useCallback(async () => {
    try {
      setRows(await listAdjustments());
      setError(null);
    } catch (reason_) {
      setError(reason_ instanceof ApiError ? reason_.message : t("inventory.err.loadAdjustments"));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Focusing the box lists the catalogue; typing narrows it. A failed search
  // said nothing and looked like an empty catalogue (QA 17 Oct 2026).
  const [browsing, setBrowsing] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  useEffect(() => {
    const q = term.trim();
    if (q.length === 1 || (q.length === 0 && !browsing)) {
      setMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      searchMedicines(q)
        .then((r) => {
          if (cancelled) return;
          setMatches(r.items);
          setSearchError(r.items.length ? null : t("inventory.noItemsMatch"));
        })
        .catch((reason) => {
          if (cancelled) return;
          setMatches([]);
          setSearchError(reason instanceof ApiError ? reason.message : t("inventory.errItemSearch"));
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [term, browsing, t]);

  useEffect(() => {
    const q = approverTerm.trim();
    if (q.length < 2) {
      setApprovers([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      listAdjustmentCandidates(q)
        .then((candidates) => {
          if (cancelled) return;
          setApproverError(null);
          // The submitter cannot be their own first approver — the server
          // refuses it 422 and the database refuses it again. The endpoint
          // already excludes the caller; this is belt and braces against a
          // stale token identity.
          setApprovers(candidates.filter((candidate) => candidate.id !== user?.id));
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          // Never swallow this. The previous version returned an empty list on
          // failure, so a lookup that was actually being refused looked exactly
          // like a colleague who does not work here.
          setApprovers([]);
          setApproverError(
            reason instanceof ApiError ? reason.message : t("inventory.err.searchStaff"),
          );
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [approverTerm, user?.id]);

  const resultingQuantity =
    batch && change !== "" && !Number.isNaN(Number(change))
      ? Number(batch.quantity) + Number(change)
      : null;

  const wouldGoNegative = resultingQuantity !== null && resultingQuantity < 0;

  const missing = [
    !item && t("inventory.col.item"),
    item && !batch && t("inventory.adjustment.batch"),
    (change === "" || Number(change) === 0) && t("inventory.adjustment.changeLabel"),
    reason.trim().length === 0 && t("inventory.adjustment.reason"),
    !firstApprover && t("inventory.adjustment.firstApprover"),
  ].filter(Boolean);
  const canSubmit = missing.length === 0 && !wouldGoNegative && !busy;

  const submit = async () => {
    if (!item || !batch || !firstApprover) return;
    setBusy(true);
    try {
      await createAdjustment({
        item_id: item.item_id,
        batch_id: batch.batch_id,
        quantity_change: change,
        reason: reason.trim(),
        first_approver_id: firstApprover.id,
      });
      setItem(null);
      setBatch(null);
      setChange("");
      setReason("");
      setFirstApprover(null);
      setApproverTerm("");
      setTerm("");
      toast.success(t("inventory.adjustment.proposedToast"));
      await reload();
    } catch (reason_) {
      toast.error(
        reason_ instanceof ApiError ? reason_.message : t("inventory.err.proposeAdjustment"),
      );
    } finally {
      setBusy(false);
    }
  };

  const decide = async (id: string, approve: boolean) => {
    setBusy(true);
    try {
      await decideAdjustment(id, { approve, reason: null });
      toast.success(t(approve ? "inventory.adjustment.approvedToast" : "inventory.adjustment.rejectedToast"));
      if (approve) onStockChange?.();
      await reload();
    } catch (reason_) {
      toast.error(reason_ instanceof ApiError ? reason_.message : t("inventory.err.recordDecision"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      {error ? (
        <p
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800"
        >
          {error}
        </p>
      ) : null}

      <section className="rounded border border-gray-200 p-4">
        <h3 className="text-base font-semibold">{t("inventory.adjustment.proposeTitle")}</h3>
        <p className="mt-1 text-sm text-gray-600">{t("inventory.adjustment.proposeHint")}</p>

        <div className="mt-4 space-y-3">
          <div>
            <span className="block text-sm text-gray-700">{t("inventory.col.item")}</span>
            {item ? (
              <div className="mt-1 flex items-center justify-between rounded bg-gray-50 p-2 text-sm">
                <span>{item.name}</span>
                <button
                  type="button"
                  className="text-xs text-primary underline"
                  onClick={() => {
                    setItem(null);
                    setBatch(null);
                  }}
                >
                  {t("common.change")}
                </button>
              </div>
            ) : (
              <>
                <input
                  className="mt-1 w-full rounded border border-gray-300 p-2"
                  placeholder={t("inventory.grn.searchMedicinesPlaceholder")}
                  value={term}
                  onFocus={() => setBrowsing(true)}
                  onChange={(event) => setTerm(event.target.value)}
                />
                {searchError ? <p className="mt-1 text-xs text-danger">{searchError}</p> : null}
                {matches.length > 0 ? (
                  <ul className="mt-1 max-h-40 overflow-auto rounded border border-gray-200 text-sm">
                    {matches.map((match) => (
                      <li key={match.item_id}>
                        <button
                          type="button"
                          className="w-full px-2 py-1 text-left hover:bg-gray-100"
                          onClick={() => {
                            setItem(match);
                            setBrowsing(false);
                            setMatches([]);
                            setTerm("");
                          }}
                        >
                          {match.name}
                          <span className="text-gray-500">
                            {" "}
                            ·{" "}
                            {match.batches.length === 1
                              ? t("inventory.search.batchesInStock", { count: match.batches.length })
                              : t("inventory.search.batchesInStockPlural", {
                                  count: match.batches.length,
                                })}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            )}
          </div>

          {item ? (
            <div>
              <span className="block text-sm text-gray-700">{t("inventory.adjustment.batch")}</span>
              {item.batches.length === 0 ? (
                <p className="mt-1 text-sm text-amber-800">{t("inventory.adjustment.noBatches")}</p>
              ) : (
                <select
                  className="mt-1 w-full rounded border border-gray-300 p-2 text-sm"
                  value={batch?.batch_id ?? ""}
                  onChange={(event) =>
                    setBatch(
                      item.batches.find((b) => b.batch_id === event.target.value) ?? null,
                    )
                  }
                >
                  <option value="">{t("inventory.adjustment.selectBatch")}</option>
                  {item.batches.map((b) => (
                    <option key={b.batch_id} value={b.batch_id}>{t("inventory.ui.batchNumberExpiresExpiryDateQuantity", { batch_number: b.batch_number, expiry_date: formatDate(b.expiry_date, locale), quantity: formatQuantity(b.quantity) })}</option>
                  ))}
                </select>
              )}
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">
              <span className="block text-gray-700">{t("inventory.adjustment.changeLabel")}</span>
              <input
                type="number"
                step="0.01"
                className="mt-1 w-full rounded border border-gray-300 p-2"
                value={change}
                onChange={(event) => setChange(event.target.value)}
              />
            </label>
            <label className="text-sm">
              <span className="block text-gray-700">{t("inventory.adjustment.reason")}</span>
              <input
                className="mt-1 w-full rounded border border-gray-300 p-2"
                placeholder={t("inventory.adjustment.reasonPlaceholder")}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
          </div>

          {batch && resultingQuantity !== null ? (
            <p
              className={`text-sm ${wouldGoNegative ? "text-red-700" : "text-gray-700"}`}
            >
              {t("inventory.adjustment.resultPreview", {
                onHand: formatQuantity(batch.quantity),
                after: formatQuantity(resultingQuantity),
              })}
              {wouldGoNegative ? <> {t("inventory.adjustment.wouldGoNegative")}</> : null}
            </p>
          ) : null}

          <div>
            <span className="block text-sm text-gray-700">
              {t("inventory.adjustment.firstApprover")}
            </span>
            <p className="text-xs text-gray-600">{t("inventory.adjustment.firstApproverHint")}</p>
            {firstApprover ? (
              <div className="mt-1 flex items-center justify-between rounded bg-gray-50 p-2 text-sm">
                <span>{firstApprover.full_name}</span>
                <button
                  type="button"
                  className="text-xs text-primary underline"
                  onClick={() => setFirstApprover(null)}
                >
                  {t("common.change")}
                </button>
              </div>
            ) : (
              <>
                <input
                  className="mt-1 w-full rounded border border-gray-300 p-2"
                  placeholder={t("inventory.adjustment.searchStaffPlaceholder")}
                  value={approverTerm}
                  onChange={(event) => setApproverTerm(event.target.value)}
                />
                {approvers.length > 0 ? (
                  <ul className="mt-1 max-h-40 overflow-auto rounded border border-gray-200 text-sm">
                    {approvers.map((candidate) => (
                      <li key={candidate.id}>
                        <button
                          type="button"
                          className="w-full px-2 py-1 text-left hover:bg-gray-100"
                          onClick={() => {
                            setFirstApprover(candidate);
                            setApprovers([]);
                            setApproverTerm("");
                          }}
                        >
                          {candidate.full_name}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {approverError ? (
                  <p role="alert" className="mt-1 text-xs text-danger">
                    {approverError}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>

        {missing.length > 0 ? (
          <p className="mt-4 text-xs text-gray-600">
            {t("inventory.adjustment.stillNeeded", { fields: missing.join(", ") })}
          </p>
        ) : null}
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit()}
          className="mt-3 rounded bg-primary px-4 py-2 text-sm text-white disabled:bg-gray-300"
        >
          {t("inventory.adjustment.proposeButton")}
        </button>
      </section>

      <section>
        <h3 className="text-base font-semibold">{t("inventory.adjustment.listTitle")}</h3>
        {rows === null ? (
          <p className="mt-2 text-sm text-gray-600">{t("common.loading")}</p>
        ) : rows.length === 0 ? (
          <p className="mt-2 text-sm text-gray-600">{t("inventory.adjustment.empty")}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {rows.map((row) => {
              const isWriteDown = Number(row.quantity_change) < 0;
              // A countersigner must be neither the proposer nor the first
              // approver. Both are named on the row so the rule is checkable by
              // the person it applies to.
              const currentUserAlreadyInChain =
                user?.id === row.created_by || user?.id === row.first_approver_id;
              return (
                <li key={row.id} className="rounded border border-gray-200 p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-medium">{row.item_name}</span>
                      <span className="text-gray-600">{" "}{t("inventory.ui.batchBatchNumberExpiresExpiryDate", { batch_number: row.batch_number, expiry_date: formatDate(row.expiry_date, locale) })}</span>
                    </div>
                    <span
                      className={`rounded px-2 py-0.5 text-xs ${
                        row.status === "approved"
                          ? "bg-green-100 text-green-800"
                          : row.status === "rejected"
                            ? "bg-red-100 text-red-800"
                            : "bg-amber-100 text-amber-900"
                      }`}
                    >
                      {t(`inventory.adjustment.status.${row.status}`)}
                    </span>
                  </div>

                  <p className="mt-1">
                    {t("inventory.adjustment.summary", {
                      change: `${isWriteDown ? "" : "+"}${formatQuantity(row.quantity_change)}`,
                      onHand: formatQuantity(row.quantity_on_hand),
                      reason: row.reason,
                    })}
                  </p>

                  <p className="mt-1 text-xs text-gray-600">
                    {t("inventory.adjustment.proposedBy", {
                      creator: row.created_by_name,
                      first: row.first_approver_name,
                    })}
                    {row.second_approver_name
                      ? t("inventory.adjustment.countersignedBy", {
                          name: row.second_approver_name,
                        })
                      : t("inventory.adjustment.awaitingCountersign")}
                  </p>

                  {row.status === "pending" ? (
                    currentUserAlreadyInChain ? (
                      <p className="mt-2 text-xs text-gray-600">
                        {t("inventory.adjustment.cannotCountersign")}
                      </p>
                    ) : (
                      <div className="mt-2 flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void decide(row.id, true)}
                          className="rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                        >
                          {t("inventory.adjustment.countersign")}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void decide(row.id, false)}
                          className="rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
                        >
                          {t("common.reject")}
                        </button>
                      </div>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
