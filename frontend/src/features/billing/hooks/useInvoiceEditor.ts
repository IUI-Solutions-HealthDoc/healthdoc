"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import {
  applyInvoiceDiscount,
  buildVisitInvoice,
  cancelInvoice,
  createSupplementaryInvoice,
  getInvoice,
  issueInvoice,
  previewVisitInvoice,
  updateInvoiceScheme,
} from "../api";
import { fromMoney, toMoney } from "../lib/money";
import { recomputeInvoiceTotals } from "../lib/calculations";
import { toast } from "@/components/ui/toast";
import type {
  AddInvoiceItemInput,
  InvoicePreviewResponse,
  InvoiceWithItems,
  SchemeOptionCode,
} from "../types";
import { translate } from "@/lib/i18n";

function schemeCodeFromOption(code: SchemeOptionCode): string | null {
  if (code === "self_pay") return null;
  if (code === "PMJAY") return "PMJAY";
  return "OTHER";
}

function optionFromSchemeCode(scheme_code: string | null): SchemeOptionCode {
  if (scheme_code === "PMJAY") return "PMJAY";
  if (scheme_code === "OTHER") return "OTHER";
  return "self_pay";
}

export function useInvoiceEditor(
  invoice: InvoiceWithItems | null,
  onSaved?: (next: InvoiceWithItems) => void,
  onSelectInvoice?: (invoiceId: string) => void,
) {
  const [draft, setDraft] = useState<InvoiceWithItems | null>(null);
  const [busy, setBusy] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<InvoicePreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [buildMessage, setBuildMessage] = useState<string | null>(null);

  useEffect(() => {
    setDraft(invoice ? structuredClone(invoice) : null);
    setPreviewOpen(false);
    setPreviewData(null);
    setPreviewLoading(false);
  }, [invoice]);

  useEffect(() => {
    if (!previewOpen || !draft || draft.status !== "draft") return;
    let cancelled = false;
    setPreviewLoading(true);
    previewVisitInvoice(draft.visit_id)
      .then((res) => {
        if (!cancelled) setPreviewData(res);
      })
      .catch(() => {
        if (!cancelled) setPreviewData(null);
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [previewOpen, draft]);

  // Manual line-item editing remains disabled; scheme and discount updates use
  // dedicated audited draft endpoints.
  const canEdit = false;
  const canBuild = draft?.status === "draft";
  const canIssue = canBuild && (draft?.items.length ?? 0) > 0;
  const canCancel = draft?.status === "draft" || draft?.status === "issued";
  const canSupplementary =
    draft?.status === "issued" || draft?.status === "partially_paid" || draft?.status === "paid";
  const schemeOption = optionFromSchemeCode(draft?.scheme_code ?? null);

  const isDirty = useMemo(() => {
    if (!invoice || !draft) return false;
    return JSON.stringify(invoice) !== JSON.stringify(draft);
  }, [invoice, draft]);

  const applyTotals = useCallback((next: InvoiceWithItems): InvoiceWithItems => {
    const totals = recomputeInvoiceTotals(
      next.items,
      next.discount_amount,
      next.scheme_adjustment,
    );
    return { ...next, ...totals };
  }, []);

  const setScheme = useCallback(
    (option: SchemeOptionCode) => {
      if (!draft || !canEdit) return;
      setDraft(
        applyTotals({
          ...draft,
          scheme_code: schemeCodeFromOption(option),
          // Keep existing scheme_adjustment; user edits it explicitly (no auto %).
          scheme_adjustment: draft.scheme_adjustment,
        }),
      );
    },
    [applyTotals, canEdit, draft],
  );

  const setDiscount = useCallback(
    (discount_amount: number) => {
      if (!draft || !canEdit) return;
      setDraft(applyTotals({ ...draft, discount_amount: toMoney(Math.max(0, discount_amount)) }));
    },
    [applyTotals, canEdit, draft],
  );

  const setSchemeAdjustment = useCallback(
    (scheme_adjustment: number) => {
      if (!draft || !canEdit) return;
      setDraft(
        applyTotals({
          ...draft,
          scheme_adjustment: toMoney(Math.max(0, scheme_adjustment)),
        }),
      );
    },
    [applyTotals, canEdit, draft],
  );

  /**
   * Draft-level fields (scheme_code, discount, scheme adjustment) have no
   * update endpoint, and after review they should not: the schema treats an
   * invoice's financial fields as derived from what was billed, frozen at
   * issue, and corrected only by cancel-and-reissue. Kept as an explicit
   * refusal rather than removed, so the button surfaces the reason instead of
   * vanishing without explanation.
   */
  const saveDraft = useCallback(async () => {
    toast.error(
      translate("billing.msg.invoiceAmountsAreNotEditableCharges") +
        "via Build; corrections are cancel-and-reissue.",
    );
  }, []);

  const build = useCallback(async () => {
    if (!draft || !canBuild) return;
    setBusy(true);
    setBuildMessage(null);
    try {
      const result = await buildVisitInvoice(draft.visit_id);
      const next = await getInvoice(result.invoice_id);
      setDraft(next);
      onSaved?.(next);
      const missing = result.unpriced_codes?.length ? translate("billing.msg.noTariffForValue", undefined, { value: result.unpriced_codes.join(", ") }) : "";
      const warning = result.warnings?.length ? ` ${result.warnings.join(" ")}` : "";
      setBuildMessage(
        translate("billing.msg.linesAddedChargeSAddedLines", undefined, { lines_added: result.lines_added, lines_skipped_unpriced: result.lines_skipped_unpriced, missing, warning }),
      );
      if (result.lines_skipped_unpriced) toast.error(translate("billing.msg.someChargesHaveNoTariffAdd"));
      else toast.success(translate("billing.msg.chargesBuilt"), translate("billing.msg.reviewTheRefreshedTotalsBeforeIssuing"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : translate("billing.msg.buildFailed"));
    } finally {
      setBusy(false);
    }
  }, [canBuild, draft, onSaved]);

  const applyScheme = useCallback(
    async (option: SchemeOptionCode) => {
      if (!draft || !canBuild) return;
      setBusy(true);
      try {
        const updated = await updateInvoiceScheme(draft.id, schemeCodeFromOption(option));
        setDraft(updated);
        onSaved?.(updated);
        toast.success(translate("billing.msg.schemeUpdated"));
      } catch (e) {
        toast.error(e instanceof Error ? e.message : translate("billing.msg.schemeUpdateFailed"));
      } finally {
        setBusy(false);
      }
    },
    [canBuild, draft, onSaved],
  );

  const applyDiscount = useCallback(
    async (discountAmount: number, reason: string) => {
      if (!draft || !canBuild) return;
      setBusy(true);
      try {
        const updated = await applyInvoiceDiscount(
          draft.id,
          Math.max(0, discountAmount).toFixed(2),
          reason.trim(),
        );
        setDraft(updated);
        onSaved?.(updated);
        toast.success(translate("billing.msg.discountUpdated"));
      } catch (e) {
        toast.error(e instanceof Error ? e.message : translate("billing.msg.discountUpdateFailed"));
      } finally {
        setBusy(false);
      }
    },
    [canBuild, draft, onSaved],
  );

  const cancelCurrent = useCallback(
    async (reason: string, reissue: boolean) => {
      if (!draft || !canCancel) return;
      setBusy(true);
      try {
        const res = await cancelInvoice(draft.id, reason.trim(), reissue);
        if (res.replacement_invoice_id) {
          const replacement = await getInvoice(res.replacement_invoice_id);
          setDraft(replacement);
          onSaved?.(replacement);
          onSelectInvoice?.(replacement.id);
          toast.success(translate("billing.msg.invoiceReissued"));
        } else {
          const refreshed = await getInvoice(draft.id);
          setDraft(refreshed);
          onSaved?.(refreshed);
          toast.success(translate("billing.msg.invoiceCancelled"));
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : translate("billing.msg.cancelFailed"));
      } finally {
        setBusy(false);
      }
    },
    [canCancel, draft, onSaved, onSelectInvoice],
  );

  const createSupplementary = useCallback(async () => {
    if (!draft || !canSupplementary) return;
    setBusy(true);
    try {
      const created = await createSupplementaryInvoice(draft.visit_id);
      onSaved?.(created);
      onSelectInvoice?.(created.id);
      toast.success(translate("billing.msg.supplementaryCreated"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : translate("billing.msg.supplementaryFailed"));
    } finally {
      setBusy(false);
    }
  }, [canSupplementary, draft, onSaved, onSelectInvoice]);

  const issue = useCallback(async () => {
    if (!draft || !canIssue) return;
    setBusy(true);
    try {
      // row_version is the concurrency guard: the server refuses a stale one
      // rather than freezing an invoice that gained a charge line since load.
      const issued = await issueInvoice(draft.id, draft.row_version ?? 1);
      setDraft(issued);
      onSaved?.(issued);
      toast.success(translate("billing.msg.invoiceIssued"), translate("billing.msg.financialFieldsAreNowFrozen"));
      setPreviewOpen(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : translate("billing.msg.issueFailed"));
    } finally {
      setBusy(false);
    }
  }, [canIssue, draft, onSaved]);

  /**
   * addItem / patchItem / removeItem: manual line editing, refused.
   *
   * No endpoint backs any of these and none should. Charges are aggregated onto
   * the draft by POST /billing/visits/{id}/invoice/build from what the lab,
   * radiology and pharmacy modules actually recorded — a line typed by hand
   * bills for work no department logged, and bypasses the accrual guard in
   * `_already_billed_reference_ids` that stops the same item being billed twice.
   *
   * Kept as explicit refusals rather than deleted so the buttons explain
   * themselves. Delete them once LineItemsEditor is read-only everywhere.
   */
  const refuseEdit = useCallback(() => {
    toast.error(
      translate("billing.msg.invoiceLinesComeFromTheDepartments") +
        "charges; a line cannot be added or edited by hand.",
    );
  }, []);

  const addItem = useCallback(async (_body: AddInvoiceItemInput) => refuseEdit(), [refuseEdit]);
  const patchItem = useCallback(
    async (
      _itemId: string,
      _patch: Partial<
        Pick<AddInvoiceItemInput, "quantity" | "unit_price" | "description" | "charge_category">
      >,
    ) => refuseEdit(),
    [refuseEdit],
  );
  const removeItem = useCallback(async (_itemId: string) => refuseEdit(), [refuseEdit]);

  return {
    draft,
    canEdit,
    canBuild,
    canIssue,
    canCancel,
    canSupplementary,
    build,
    buildMessage,
    busy,
    isDirty,
    schemeOption,
    previewOpen,
    setPreviewOpen,
    previewData,
    previewLoading,
    setScheme,
    setDiscount,
    setSchemeAdjustment,
    applyScheme,
    applyDiscount,
    cancelCurrent,
    createSupplementary,
    saveDraft,
    issue,
    addItem,
    patchItem,
    removeItem,
    /** Numeric helpers for controlled inputs */
    discountNumber: draft ? fromMoney(draft.discount_amount) : 0,
    schemeAdjustmentNumber: draft ? fromMoney(draft.scheme_adjustment) : 0,
  };
}
