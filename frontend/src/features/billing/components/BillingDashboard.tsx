"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { toast } from "@/components/ui/toast";
import { useAuth } from "@/providers/auth-provider";
import { useLocale, translate } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { createRefund, getInvoice } from "../api";
import { useCollectPayment } from "../hooks/useCollectPayment";
import { useInvoiceDetail } from "../hooks/useInvoiceDetail";
import { useInvoiceEditor } from "../hooks/useInvoiceEditor";
import { useInvoicePayments } from "../hooks/useInvoicePayments";
import { useInvoices } from "../hooks/useInvoices";
import type { InvoiceWithItems } from "../types";
import { InvoiceHeader } from "./InvoiceHeader";
import { InvoiceListPanel } from "./InvoiceListPanel";
import { InvoicePreviewModal } from "./InvoicePreviewModal";
import { InvoiceTotals } from "./InvoiceTotals";
import { LineItemsEditor } from "./LineItemsEditor";
import { PaymentsPanel } from "./PaymentsPanel";
import { SchemeSelector } from "./SchemeSelector";

import "../receipt-print.css";

/** What the discount box accepts while typing: rupees and up to two decimals. */
const DISCOUNT_TYPING = /^\d*(\.\d{0,2})?$/;

export function BillingDashboard() {
  const { t } = useLocale();
  const {
    invoices,
    loading: listLoading,
    error: listError,
    filters,
    total,
    setPage,
    setQuery,
    setStatus,
    refresh: refreshList,
  } = useInvoices({ status: "all" });

  const [selectedId, setSelectedId] = useState<string | null>(null);

  const handleSelect = (id: string) => {
    setSelectedId(id);
  };

  return (
    <PageShell>
      <PageHeader
        title={t("billing.title")}
        subtitle={t("billing.subtitle")}
        actions={
          <RefreshButton onClick={() => void refreshList()} loading={listLoading} />
        }
      />

      {listError ? (
        <Typography role="alert" sx={{ color: meridian.danger, fontSize: "0.875rem" }}>
          {listError}
        </Typography>
      ) : null}

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr", lg: "360px 1fr" },
          gap: 2.5,
          alignItems: "start",
        }}
      >
        <InvoiceListPanel
          invoices={invoices}
          loading={listLoading}
          query={filters.query ?? ""}
          status={filters.status ?? "all"}
          selectedId={selectedId}
          page={filters.page ?? 1}
          pageSize={filters.page_size ?? 20}
          total={total}
          onPageChange={setPage}
          onQueryChange={setQuery}
          onStatusChange={setStatus}
          onSelect={handleSelect}
        />

        <InvoiceWorkspace
          key={selectedId ?? "none"}
          selectedId={selectedId}
          onSelectInvoice={handleSelect}
          refreshList={refreshList}
        />
      </Box>
    </PageShell>
  );
}

function InvoiceWorkspace({
  selectedId,
  onSelectInvoice,
  refreshList,
}: {
  selectedId: string | null;
  onSelectInvoice: (id: string) => void;
  refreshList: () => Promise<void>;
}) {
  // All invoice-specific state shares this keyed lifetime: detail, editor,
  // preview, collection and reversal. A response may finish for the previous
  // invoice, but it cannot update the next invoice's workspace or dialogs.
  const { t } = useLocale();
  const { user } = useAuth();
  const [refundBusy, setRefundBusy] = useState(false);
  const [discountInput, setDiscountInput] = useState("");
  const [discountReason, setDiscountReason] = useState("");
  const [cancelPanelOpen, setCancelPanelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const { invoice, setInvoice, loading: detailLoading, error: detailError, refresh } = useInvoiceDetail(selectedId);
  const onSaved = useCallback((next: InvoiceWithItems) => {
    setInvoice(next);
    void refreshList();
  }, [refreshList, setInvoice]);
  const editor = useInvoiceEditor(invoice, onSaved, onSelectInvoice);
  const paymentsHook = useInvoicePayments(selectedId, invoice?.row_version);
  const { refresh: refreshPayments } = paymentsHook;
  const onPaymentSaved = useCallback((next: InvoiceWithItems) => {
    setInvoice(next);
    void refreshList();
    void refreshPayments();
  }, [refreshList, refreshPayments, setInvoice]);
  const collect = useCollectPayment(selectedId, onPaymentSaved);
  // On a narrow window the details open below the list; bring them into view.
  const panelRef = useRef<HTMLDivElement>(null);
  const shownId = editor.draft?.id === selectedId ? selectedId : null;
  useEffect(() => {
    const panel = panelRef.current;
    if (shownId && panel && panel.getBoundingClientRect().top > window.innerHeight * 0.6) {
      panel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [shownId]);

  const canCollect = !!editor.draft &&
    (editor.draft.status === "issued" || editor.draft.status === "partially_paid");
  const showPayments = !!editor.draft &&
    editor.draft.status !== "draft" && editor.draft.status !== "cancelled";

  return (
    <Stack ref={panelRef} spacing={2.5} component="section" aria-label={t("billing.ui.invoiceDetails")} sx={{ scrollMarginTop: "80px" }}>
      {!selectedId ? (
        <Box
          sx={{
            borderRadius: "16px",
            border: `1px dashed ${meridian.border}`,
            p: 4,
            textAlign: "center",
            color: meridian.textSecondary,
          }}
        >{t("billing.ui.selectAnInvoiceFromTheList")}</Box>
      ) : detailError ? (
        <Box>
          <Typography role="alert" sx={{ color: meridian.danger }}>{detailError}</Typography>
          <Button onClick={() => void refresh()}>{t("billing.ui.retryInvoice")}</Button>
        </Box>
      ) : detailLoading || !editor.draft || editor.draft.id !== selectedId ? (
        <Typography sx={{ color: meridian.textSecondary }}>{t("billing.loadingInvoice")}</Typography>
      ) : (
        <>
          {!editor.canBuild ? (
            <Typography
              sx={{
                px: 2,
                py: 1.25,
                borderRadius: "12px",
                backgroundColor: "#e8eef5",
                color: meridian.brandPrimary,
                fontSize: "0.875rem",
                fontWeight: 600,
              }}
            >{t("billing.ui.thisInvoiceIsNotADraft")}</Typography>
          ) : null}

          <InvoiceHeader invoice={editor.draft} />
          <Typography sx={{ color: meridian.textSecondary, fontSize: "0.875rem" }}>{t("billing.ui.chargesAndTotalsAreServerCalculated")}</Typography>

          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: { xs: "1fr", md: "1.2fr 0.8fr" },
              gap: 2.5,
            }}
          >
            <SchemeSelector
              value={editor.schemeOption}
              readOnly={!editor.canBuild}
              disabled={editor.busy}
              onChange={(code) => void editor.applyScheme(code)}
            />
            <InvoiceTotals
              gross_amount={editor.draft.gross_amount}
              discount_amount={editor.draft.discount_amount}
              scheme_adjustment={editor.draft.scheme_adjustment}
              net_amount={editor.draft.net_amount}
              canEdit={editor.canEdit}
              onDiscountChange={editor.setDiscount}
            />
          </Box>

          {editor.canBuild ? (
            <Box
              sx={{
                borderRadius: "12px",
                border: `1px solid ${meridian.border}`,
                bgcolor: meridian.surface,
                p: 2,
              }}
            >
              <Typography sx={{ fontSize: "0.875rem", fontWeight: 700, mb: 2, color: meridian.textPrimary }}>
                {t("billing.discount.panelTitle")}
              </Typography>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5} sx={{ alignItems: { sm: "center" } }}>
                {/* Text, not number: a number input adds spinner arrows, takes
                    "e", "+" and "-", and its step of 1 refuses paise. */}
                <TextField
                  type="text"
                  size="small"
                  label={t("billing.ui.discountAmount")}
                  value={discountInput}
                  onChange={(e) => {
                    if (DISCOUNT_TYPING.test(e.target.value)) setDiscountInput(e.target.value);
                  }}
                  placeholder="0.00"
                  slotProps={{ inputLabel: { shrink: true }, htmlInput: { inputMode: "decimal" } }}
                  sx={{ width: { xs: "100%", sm: 200 } }}
                />
                <TextField
                  size="small"
                  label={t("billing.discount.reasonLabel")}
                  value={discountReason}
                  onChange={(e) => setDiscountReason(e.target.value)}
                  placeholder={t("billing.discount.reasonPlaceholder")}
                  slotProps={{ inputLabel: { shrink: true } }}
                  sx={{ flex: 1 }}
                />
                <Button
                  size="small"
                  variant="outlined"
                  disabled={
                    editor.busy ||
                    !/\d/.test(discountInput) ||
                    discountReason.trim().length < 3
                  }
                  onClick={async () => {
                    await editor.applyDiscount(Number(discountInput), discountReason);
                    setDiscountInput("");
                    setDiscountReason("");
                  }}
                  sx={{ height: 40, textTransform: "none", fontWeight: 600, borderRadius: "10px", whiteSpace: "nowrap" }}
                >
                  {t("billing.discount.applyButton")}
                </Button>
              </Stack>
              <Typography variant="caption" component="p" sx={{ mt: 1.5, color: meridian.textSecondary }}>
                {t("billing.discount.help")}
              </Typography>
            </Box>
          ) : null}

          <LineItemsEditor
            items={editor.draft.items}
            canEdit={editor.canEdit}
            busy={editor.busy}
            scheme_code={editor.draft.scheme_code}
            onAdd={editor.addItem}
            onPatch={editor.patchItem}
            onRemove={editor.removeItem}
          />

          <Stack direction="row" useFlexGap sx={{ gap: 1.25, flexWrap: "wrap" }}>
            {editor.canBuild ? (
              <>
                <Button
                  variant="outlined"
                  disabled={editor.busy}
                  onClick={() => void editor.build()}
                  sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
                >
                  {t("billing.buildCharges")}
                </Button>
                <Button
                  variant="outlined"
                  disabled={editor.busy}
                  onClick={() => editor.setPreviewOpen(true)}
                  sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
                >
                  {t("billing.preview")}
                </Button>
                <Button
                  variant="contained"
                  disabled={editor.busy || !editor.canIssue}
                  onClick={() => {
                    editor.setPreviewOpen(true);
                    toast.info(translate("billing.msg.reviewTotals"), translate("billing.msg.confirmIssueFromThePreviewDialog"));
                  }}
                  sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
                >
                  {t("billing.issue")}
                </Button>
              </>
            ) : null}
            {editor.canSupplementary ? (
              <Button
                variant="outlined"
                disabled={editor.busy}
                onClick={() => void editor.createSupplementary()}
                sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
              >
                {t("billing.supplementaryInvoice")}
              </Button>
            ) : null}
            {editor.canCancel ? (
              <Button
                variant="outlined"
                color="error"
                disabled={editor.busy}
                onClick={() => setCancelPanelOpen((open) => !open)}
                sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
              >
                {t("billing.cancelOrReissue")}
              </Button>
            ) : null}
          </Stack>
          {cancelPanelOpen && editor.canCancel ? (
            <Box
              sx={{
                borderRadius: "12px",
                border: "1px solid #fecaca",
                bgcolor: "#fef2f2",
                p: 2,
              }}
            >
              <Typography sx={{ fontSize: "0.875rem", fontWeight: 700, mb: 1, color: "#991b1b" }}>
                {t("billing.cancelPanelTitle")}
              </Typography>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1.25} sx={{ alignItems: { sm: "center" } }}>
                <TextField
                  size="small"
                  label={t("billing.cancelReasonLabel")}
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  sx={{ flex: 1, bgcolor: "#fff" }}
                />
                <Button
                  size="small"
                  variant="outlined"
                  color="error"
                  disabled={editor.busy || cancelReason.trim().length < 3}
                  onClick={async () => {
                    await editor.cancelCurrent(cancelReason, false);
                    setCancelReason("");
                    setCancelPanelOpen(false);
                  }}
                  sx={{ textTransform: "none", fontWeight: 600 }}
                >
                  {t("billing.cancelOnly")}
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  color="error"
                  disabled={editor.busy || cancelReason.trim().length < 3}
                  onClick={async () => {
                    await editor.cancelCurrent(cancelReason, true);
                    setCancelReason("");
                    setCancelPanelOpen(false);
                  }}
                  sx={{ textTransform: "none", fontWeight: 600 }}
                >
                  {t("billing.cancelAndReissue")}
                </Button>
              </Stack>
            </Box>
          ) : null}
          {editor.buildMessage ? <Typography role="status">{editor.buildMessage}</Typography> : null}

          {showPayments ? (
            <>
            {paymentsHook.error ? (
              <Typography role="alert" sx={{ color: meridian.danger, fontSize: "0.875rem" }}>
                {paymentsHook.error}
              </Typography>
            ) : null}
            <PaymentsPanel
              key={`${editor.draft.id}:${editor.draft.row_version}`}
              invoice={editor.draft}
              payments={paymentsHook.payments}
              loading={paymentsHook.loading}
              busy={collect.busy || refundBusy}
              balanceDue={paymentsHook.balance_due}
              paidTotal={paymentsHook.paid_total}
              refundedTotal={paymentsHook.refunded_total}
              canCollect={canCollect && !paymentsHook.loading && !paymentsHook.error}
              canRefund={user?.role === "admin" && !paymentsHook.loading && !paymentsHook.error}
              onCollect={async (body) => {
                await collect.submit(body);
              }}
              onRefund={async (paymentId, body) => {
                setRefundBusy(true);
                try {
                  // Returns the refund alone; re-read the invoice for the
                  // new balance rather than assuming it.
                  const refund = await createRefund(paymentId, body);
                  toast.success(translate("billing.msg.paymentReversed"), refund.refund_number);
                  if (selectedId) onPaymentSaved(await getInvoice(selectedId));
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : translate("billing.msg.reversalFailed"));
                  throw e;
                } finally {
                  setRefundBusy(false);
                }
              }}
            />
            </>
          ) : null}

          <InvoicePreviewModal
            open={editor.previewOpen}
            invoice={editor.draft}
            previewData={editor.previewData}
            previewLoading={editor.previewLoading}
            canIssue={editor.canIssue}
            busy={editor.busy}
            onClose={() => editor.setPreviewOpen(false)}
            onIssue={() => void editor.issue()}
          />
        </>
      )}
    </Stack>
  );
}
