"use client";

import { useEffect, useState } from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { useLocale } from "@/lib/i18n";
import { MetricCard } from "@/components/ui/MetricCard";
import { DataTable, type DataTableColumn } from "@/components/tables/DataTable";
import { meridian } from "@/styles/theme";
import {
  getDailyRevenue,
  getPendingInvoices,
  getSchemeBreakdown,
} from "@/features/billing/api/mis";
import { formatINR } from "@/features/billing/lib/formatters";
import { fromMoney } from "@/features/billing/lib/money";
import type {
  DailyRevenueResponse,
  PendingInvoicesResponse,
  SchemeBreakdownLine,
  SchemeBreakdownResponse,
} from "@/features/billing/types";

/**
 * Live BE surface: GET /billing/mis/*
 * Separate from GET /reports/kpis, which IS implemented and is what MisDashboard
 * uses. The distinction is deliberate: billing MIS computes LIVE because a
 * cashier closing the till needs today's number, while a KPI snapshot is a
 * value committed for a period that has ended and must not move when reopened.
 */
export function BillingMisPanel() {
  const { t } = useLocale();
  const [revenue, setRevenue] = useState<DailyRevenueResponse | null>(null);
  const [pending, setPending] = useState<PendingInvoicesResponse | null>(null);
  const [schemes, setSchemes] = useState<SchemeBreakdownResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Empty until the first response: the server fills in the facility's own
  // business date. Seeding these from the browser clock (or a constant) is
  // how this card once showed a July window in December.
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [applied, setApplied] = useState<{ date_from?: string; date_to?: string }>({});
  const rangeInvalid = Boolean(dateFrom && dateTo && dateFrom > dateTo);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      getDailyRevenue(applied),
      getPendingInvoices(),
      getSchemeBreakdown(applied),
    ])
      .then(([rev, pen, sch]) => {
        if (cancelled) return;
        setRevenue(rev);
        setPending(pen);
        setSchemes(sch);
        setDateFrom(rev.date_from);
        setDateTo(rev.date_to);
        setError(null);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : t("reports.billingMis.errLoad"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied]);

  const applyRange = (nextFrom: string, nextTo: string) => {
    if (!nextFrom || !nextTo || nextFrom > nextTo) return;
    if (nextFrom === applied.date_from && nextTo === applied.date_to) return;
    setApplied({ date_from: nextFrom, date_to: nextTo });
  };

  const schemeColumns: DataTableColumn<SchemeBreakdownLine>[] = [
    { key: "scheme_code", label: t("reports.billingMis.col.scheme"), render: (r) => r.scheme_code },
    { key: "invoice_count", label: t("reports.billingMis.col.invoices"), render: (r) => String(r.invoice_count) },
    {
      key: "net_billed",
      label: t("reports.billingMis.col.netBilled"),
      align: "right",
      render: (r) => formatINR(fromMoney(r.net_billed)),
    },
    {
      key: "collected_total",
      label: t("reports.billingMis.col.collected"),
      align: "right",
      render: (r) => formatINR(fromMoney(r.collected_total)),
    },
  ];

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <Box>
        <Typography
          sx={{
            m: 0,
            fontSize: "0.6875rem",
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: meridian.textSecondary,
          }}
        >
          {t("reports.billingMis.eyebrow")}
        </Typography>
        <Typography sx={{ m: 0, mt: 0.5, fontSize: "1.125rem", fontWeight: 700 }}>
          {t("reports.billingMis.title")}
        </Typography>
        <Typography sx={{ m: 0, mt: 0.5, fontSize: "0.8125rem", color: meridian.textSecondary }}>
          {t("reports.billingMis.subtitle")}
        </Typography>
        <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 1.5 }}>
          <TextField
            size="small"
            type="date"
            id="billing-mis-date-from"
            name="billing_mis_date_from"
            label={t("reports.kpi.from")}
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              applyRange(e.target.value, dateTo);
            }}
            slotProps={{ inputLabel: { shrink: true }, htmlInput: { max: dateTo || undefined } }}
            sx={{ minWidth: 170 }}
          />
          <TextField
            size="small"
            type="date"
            id="billing-mis-date-to"
            name="billing_mis_date_to"
            label={t("reports.kpi.to")}
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              applyRange(dateFrom, e.target.value);
            }}
            error={rangeInvalid}
            helperText={rangeInvalid ? t("reports.kpi.customRangeInvalid") : undefined}
            slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: dateFrom || undefined } }}
            sx={{ minWidth: 170 }}
          />
        </Stack>
      </Box>

      {error ? (
        <Typography sx={{ color: meridian.danger, fontSize: "0.875rem" }}>{error}</Typography>
      ) : null}

      <Box
        sx={{
          display: "grid",
          gap: 2,
          gridTemplateColumns: { xs: "1fr", sm: "repeat(3, 1fr)" },
        }}
      >
        <MetricCard
          label={t("reports.billingMis.netRevenue")}
          value={
            revenue ? formatINR(fromMoney(revenue.total_net_revenue)) : "—"
          }
          loading={loading}
        />
        <MetricCard
          label={t("reports.billingMis.pendingInvoices")}
          value={pending ? String(pending.count) : "—"}
          loading={loading}
        />
        <MetricCard
          label={t("reports.billingMis.balanceDue")}
          value={
            pending ? formatINR(fromMoney(pending.total_balance_due)) : "—"
          }
          loading={loading}
        />
      </Box>

      <Stack spacing={1}>
        <Typography sx={{ fontWeight: 600, fontSize: "0.9375rem" }}>
          {t("reports.billingMis.schemeBreakdown")}
        </Typography>
        <DataTable
          columns={schemeColumns}
          rows={schemes?.lines ?? []}
          getRowId={(r) => r.scheme_code}
          emptyMessage={loading ? t("reports.billingMis.loading") : t("reports.billingMis.emptySchemes")}
        />
      </Stack>
    </Box>
  );
}
