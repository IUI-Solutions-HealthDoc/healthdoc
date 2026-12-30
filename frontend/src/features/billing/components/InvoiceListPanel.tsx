"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { useLocale, type MessageKey } from "@/lib/i18n";
import { visitTypeShort } from "@/lib/visit-type";
import { meridian } from "@/styles/theme";
import { formatINR } from "../lib/formatters";
import { InvoiceStatusChip } from "./InvoiceStatusChip";
import type { InvoiceStatus, InvoiceWithItems } from "../types";

const INVOICE_STATUS_OPTIONS: { value: InvoiceStatus | "all"; labelKey: MessageKey }[] = [
  { value: "all", labelKey: "billing.invoiceStatus.all" },
  { value: "draft", labelKey: "billing.invoiceStatus.draft" },
  { value: "issued", labelKey: "billing.invoiceStatus.issued" },
  { value: "partially_paid", labelKey: "billing.invoiceStatus.partially_paid" },
  { value: "paid", labelKey: "billing.invoiceStatus.paid" },
  { value: "waived", labelKey: "billing.invoiceStatus.waived" },
  { value: "cancelled", labelKey: "billing.invoiceStatus.cancelled" },
];

type Props = {
  invoices: InvoiceWithItems[];
  loading: boolean;
  query: string;
  status: InvoiceStatus | "all";
  selectedId: string | null;
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onQueryChange: (q: string) => void;
  onStatusChange: (s: InvoiceStatus | "all") => void;
  onSelect: (id: string) => void;
};

export function InvoiceListPanel({
  invoices,
  loading,
  query,
  status,
  selectedId,
  page,
  pageSize,
  total,
  onPageChange,
  onQueryChange,
  onStatusChange,
  onSelect,
}: Props) {
  const { t } = useLocale();
  return (
    <Box
      sx={{
        borderRadius: "16px",
        border: `1px solid ${meridian.border}`,
        background: `linear-gradient(180deg, ${meridian.surface} 0%, #fbfcfe 100%)`,
        boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        minHeight: 480,
        height: { lg: "calc(100vh - 120px)" },
        maxHeight: { lg: "calc(100vh - 120px)" },
        position: { lg: "sticky" },
        top: { lg: 84 },
      }}
    >
      <Box sx={{ px: 2.5, pt: 2.25, pb: 1.75, flexShrink: 0 }}>
        <Typography
          sx={{
            m: 0,
            fontSize: "1.0625rem",
            fontWeight: 700,
            color: meridian.textPrimary,
            letterSpacing: "-0.02em",
          }}
        >
          {t("billing.invoicesTitle")}
        </Typography>
        <Typography sx={{ m: 0, mt: 0.4, fontSize: "0.8125rem", color: meridian.textSecondary }}>
          {t("billing.invoicesHint")}
        </Typography>
      </Box>

      <Stack spacing={1.25} sx={{ px: 2.5, pb: 2, flexShrink: 0 }}>
        <TextField
          size="small"
          placeholder={t("billing.searchInvoicesPlaceholder")}
          label={t("billing.searchInvoices")}
          slotProps={{ htmlInput: { maxLength: 120 } }}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        <TextField
          select
          size="small"
          label={t("billing.invoiceStatusLabel")}
          value={status}
          onChange={(e) => onStatusChange(e.target.value as InvoiceStatus | "all")}
        >
          {INVOICE_STATUS_OPTIONS.map((option) => (
            <MenuItem key={option.value} value={option.value}>
              {t(option.labelKey)}
            </MenuItem>
          ))}
        </TextField>
      </Stack>

      <Box sx={{ flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden", borderTop: `1px solid rgb(0 31 84 / 0.08)` }}>
        {loading ? (
          <Typography sx={{ p: 2.5, color: meridian.textSecondary, fontSize: "0.875rem" }}>
            {t("common.loading")}
          </Typography>
        ) : invoices.length === 0 ? (
          <Typography sx={{ p: 2.5, color: meridian.textSecondary, fontSize: "0.875rem" }}>
            {t("billing.noInvoicesMatch")}
          </Typography>
        ) : (
          invoices.map((inv) => {
            const selected = inv.id === selectedId;
            return (
              <Button
                key={inv.id}
                onClick={() => onSelect(inv.id)}
                sx={{
                  display: "block",
                  width: "100%",
                  minWidth: 0,
                  overflow: "hidden",
                  textAlign: "left",
                  textTransform: "none",
                  borderRadius: 0,
                  px: 2.5,
                  py: 1.5,
                  borderBottom: `1px solid rgb(0 31 84 / 0.06)`,
                  backgroundColor: selected ? "rgb(0 31 84 / 0.06)" : "transparent",
                  "&:hover": { backgroundColor: "rgb(0 31 84 / 0.04)" },
                }}
              >
                <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", gap: 1, mb: 0.5, minWidth: 0 }}>
                  <Typography
                    noWrap
                    sx={{
                      fontWeight: 700,
                      fontSize: "0.875rem",
                      color: meridian.textPrimary,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                      flex: 1,
                    }}
                  >
                    {inv.patient?.full_name ?? inv.patient_id}
                  </Typography>
                  <Box sx={{ flexShrink: 0 }}>
                    <InvoiceStatusChip status={inv.status} />
                  </Box>
                </Stack>
                <Typography
                  noWrap
                  sx={{
                    fontSize: "0.75rem",
                    color: meridian.textSecondary,
                    fontFamily: "var(--font-ibm-plex-mono), monospace",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {inv.invoice_number}
                </Typography>
                <Typography
                  noWrap
                  sx={{
                    fontSize: "0.75rem",
                    color: meridian.textSecondary,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {inv.patient?.uhid ?? "—"} ·{" "}
                  {visitTypeShort(inv.visit?.visit_type, t)} ·{" "}
                  {formatINR(inv.net_amount)}
                </Typography>
              </Button>
            );
          })
        )}
      </Box>
      <Stack direction="row" sx={{ flexShrink: 0, p: 1.5, gap: 1, alignItems: "center", justifyContent: "space-between", borderTop: `1px solid rgb(0 31 84 / 0.06)` }}>
        <Button disabled={loading || page <= 1} onClick={() => onPageChange(page - 1)}>{t("common.previous")}</Button>
        <Typography variant="caption">{t("billing.ui.pagePageOfPagesizeTotalInvoices", { page, pageSize: Math.max(1, Math.ceil(total / pageSize)), total })}</Typography>
        <Button disabled={loading || page * pageSize >= total} onClick={() => onPageChange(page + 1)}>{t("common.next")}</Button>
      </Stack>
    </Box>
  );
}
