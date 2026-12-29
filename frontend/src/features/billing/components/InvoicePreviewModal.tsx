"use client";

import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { Modal } from "@/components/ui/Modal";
import { meridian } from "@/styles/theme";
import { useLocale } from "@/lib/i18n";
import { chargeCategoryLabel } from "../lib/labels";
import { formatINR } from "../lib/formatters";
import type { InvoicePreviewResponse, InvoiceWithItems } from "../types";

type Props = {
  open: boolean;
  invoice: InvoiceWithItems | null;
  previewData?: InvoicePreviewResponse | null;
  previewLoading?: boolean;
  canIssue: boolean;
  busy?: boolean;
  onClose: () => void;
  onIssue: () => void;
};

export function InvoicePreviewModal({
  open,
  invoice,
  previewData,
  previewLoading,
  canIssue,
  busy,
  onClose,
  onIssue,
}: Props) {
  const { t } = useLocale();
  if (!invoice) return null;
  const readyLines = previewData?.new_charge_lines.filter((line) => line.priced).length ?? 0;
  const unpricedLines = (previewData?.new_charge_lines.length ?? 0) - readyLines;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("billing.ui.invoicePreview")}
      size="md"
      loading={busy}
      actions={
        <>
          <Button onClick={onClose} sx={{ textTransform: "none" }}>{t("common.close")}</Button>
          {canIssue ? (
            <Button
              variant="contained"
              onClick={onIssue}
              sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
            >{t("billing.ui.issueInvoice")}</Button>
          ) : null}
        </>
      }
    >
      <Stack spacing={2}>
        <Typography sx={{ color: meridian.textSecondary, fontSize: "0.875rem" }}>
          {invoice.invoice_number} ·{" "}
          {invoice.patient?.full_name && invoice.patient?.uhid && invoice.patient.full_name.includes(invoice.patient.uhid)
            ? invoice.patient.full_name
            : `${invoice.patient?.full_name ?? ""} (${invoice.patient?.uhid ?? "—"})`}{" "}{t("billing.ui.scheme")}{" "}
          {invoice.scheme_code ?? "Self-pay"}
        </Typography>

        <Stack spacing={1}>
          {invoice.items.map((item) => (
            <Stack
              key={item.id}
              direction="row"
              sx={{ justifyContent: "space-between", gap: 2 }}
            >
              <Typography sx={{ fontSize: "0.875rem", color: meridian.textPrimary }}>
                {chargeCategoryLabel(t, item.charge_category)} — {item.description} ×{" "}
                {item.quantity}
              </Typography>
              <Typography sx={{ fontWeight: 600, fontSize: "0.875rem" }}>
                {formatINR(item.amount)}
              </Typography>
            </Stack>
          ))}
        </Stack>

        {previewLoading ? (
          <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
            {t("billing.preview.checkingUnbilled")}
          </Typography>
        ) : previewData && previewData.new_charge_lines.length > 0 ? (
          <Stack
            spacing={0.75}
            sx={{
              borderRadius: "10px",
              border: "1px solid #f59e0b",
              backgroundColor: "#fffbeb",
              p: 1.5,
            }}
          >
            {readyLines > 0 ? (
              <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, color: "#92400e" }}>
                {t("billing.preview.unbilledNotice", { count: readyLines })}
              </Typography>
            ) : null}
            {unpricedLines > 0 ? (
              <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, color: "#92400e" }}>
                {t("billing.preview.unpricedNotice", { count: unpricedLines })}
              </Typography>
            ) : null}
            {previewData.new_charge_lines.map((line) => (
              <Stack
                key={`${line.reference_type}:${line.reference_id}`}
                direction="row"
                sx={{ justifyContent: "space-between", gap: 2 }}
              >
                <Typography sx={{ fontSize: "0.75rem", color: "#78350f" }}>
                  {chargeCategoryLabel(t, line.charge_category)} — {line.description} ×{" "}
                  {line.quantity}
                  {!line.priced ? ` (${t("billing.preview.unpricedTag")})` : ""}
                </Typography>
                <Typography sx={{ fontSize: "0.75rem", fontWeight: 600, color: "#78350f" }}>
                  {line.priced
                    ? formatINR(
                        typeof line.amount === "object"
                          ? line.amount
                          : Number(line.amount as unknown as string),
                      )
                    : "—"}
                </Typography>
              </Stack>
            ))}
          </Stack>
        ) : null}

        <Stack spacing={0.75} sx={{ borderTop: `1px solid ${meridian.border}`, pt: 1.5 }}>
          <Typography sx={{ fontSize: "0.875rem" }}>{t("billing.ui.grossGrossAmount", { gross_amount: formatINR(invoice.gross_amount) })}</Typography>
          <Typography sx={{ fontSize: "0.875rem" }}>{t("billing.ui.discountDiscountAmount", { discount_amount: formatINR(invoice.discount_amount) })}</Typography>
          <Typography sx={{ fontSize: "0.875rem" }}>{t("billing.ui.schemeAdjustmentSchemeAdjustment", { scheme_adjustment: formatINR(invoice.scheme_adjustment) })}</Typography>
          <Typography sx={{ fontWeight: 700, fontSize: "1rem", color: meridian.textPrimary }}>{t("billing.ui.netNetAmount", { net_amount: formatINR(invoice.net_amount) })}</Typography>
        </Stack>
      </Stack>
    </Modal>
  );
}
