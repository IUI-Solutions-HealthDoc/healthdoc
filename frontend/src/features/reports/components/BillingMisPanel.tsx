"use client";

import { useEffect, useState } from "react";
import ReceiptLongOutlinedIcon from "@mui/icons-material/ReceiptLongOutlined";
import RefreshIcon from "@mui/icons-material/Refresh";
import Box from "@mui/material/Box";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import IconButton from "@mui/material/IconButton";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { useLocale } from "@/lib/i18n";
import {
  getDailyRevenue,
  getPendingInvoices,
  getSchemeBreakdown,
} from "@/features/billing/api/mis";
import { schemeLabel } from "@/features/billing/constants";
import { formatINR } from "@/features/billing/lib/formatters";
import { fromMoney } from "@/features/billing/lib/money";
import type {
  DailyRevenueResponse,
  PendingInvoicesResponse,
  SchemeBreakdownResponse,
} from "@/features/billing/types";

/** A year typed into a date input arrives one digit at a time (0002, 0020,
 * 0202, 2026) and each step is a complete date, so refuse what cannot be real. */
const EARLIEST_DATE = "2000-01-01";

/** Same tints as the tiles in EdCensusPanel, which sits above this card. */
const TILES = {
  revenue: { bg: "#e8f5e9", border: "#c8e6c9", text: "#2e7d32" },
  pending: { bg: "#e3f2fd", border: "#bbdefb", text: "#1565c0" },
  due: { bg: "#ffebee", border: "#ffcdd2", text: "#c62828" },
};

function KpiTile({ label, value, note, tint }: { label: string; value: string; note?: string; tint: (typeof TILES)["due"] }) {
  return (
    <Box sx={{ p: 1.5, borderRadius: 1.5, bgcolor: tint.bg, border: `1px solid ${tint.border}`, textAlign: "center" }}>
      <Typography variant="caption" sx={{ color: tint.text, fontWeight: 600, textTransform: "uppercase" }}>
        {label}
      </Typography>
      <Typography variant="h5" sx={{ mt: 0.5, color: tint.text, fontWeight: 800, fontVariantNumeric: "tabular-nums" }}>
        {value}
      </Typography>
      {note ? (
        <Typography variant="caption" sx={{ display: "block", mt: 0.25, color: tint.text }}>{note}</Typography>
      ) : null}
    </Box>
  );
}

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
  const [allPending, setAllPending] = useState<PendingInvoicesResponse | null>(null);
  const [schemes, setSchemes] = useState<SchemeBreakdownResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Empty until the first response: the server fills in the facility's own
  // business date. Seeding these from the browser clock (or a constant) is
  // how this card once showed a July window in December.
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [applied, setApplied] = useState<{ date_from?: string; date_to?: string }>({});
  const [reload, setReload] = useState(0);
  // The facility's date, read from the unfiltered response. The browser clock
  // may be wrong or in another timezone.
  const [businessToday, setBusinessToday] = useState("");
  const isFuture = (date: string) => Boolean(businessToday && date > businessToday);
  const rangeInvalid = Boolean(dateFrom && dateTo && dateFrom > dateTo);
  const fromError = isFuture(dateFrom) ? t("reports.billingMis.futureDate") : undefined;
  const toError = isFuture(dateTo)
    ? t("reports.billingMis.futureDate")
    : rangeInvalid && !fromError ? t("reports.kpi.customRangeInvalid") : undefined;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      getDailyRevenue(applied),
      getPendingInvoices(),
      getSchemeBreakdown(applied),
    ])
      .then(async ([rev, allPending, sch]) => {
        // The first response names the facility's own business day, so the
        // invoices of the period can only be asked for once it is known.
        const pen = await getPendingInvoices({ date_from: rev.date_from, date_to: rev.date_to });
        if (cancelled) return;
        setRevenue(rev);
        setPending(pen);
        setAllPending(allPending);
        setSchemes(sch);
        setDateFrom(rev.date_from);
        setDateTo(rev.date_to);
        if (!applied.date_to) setBusinessToday(rev.date_to);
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
  }, [applied, reload]);

  const applyRange = (nextFrom: string, nextTo: string) => {
    if (!nextFrom || !nextTo || nextFrom > nextTo) return;
    if (nextFrom < EARLIEST_DATE || isFuture(nextFrom) || isFuture(nextTo)) return;
    if (nextFrom === applied.date_from && nextTo === applied.date_to) return;
    setApplied({ date_from: nextFrom, date_to: nextTo });
  };

  const latestFrom = dateTo && !isFuture(dateTo) ? dateTo : businessToday;

  return (
    <Card
      variant="outlined"
      sx={{
        borderRadius: 2,
        boxShadow: "0 2px 10px rgba(0,0,0,0.04)",
        borderColor: "divider",
        overflow: "hidden",
      }}
    >
      <Box
        sx={{
          px: 3,
          py: 2,
          bgcolor: (theme) => (theme.palette.mode === "dark" ? "grey.900" : "grey.50"),
          borderBottom: 1,
          borderColor: "divider",
          display: "flex",
          flexWrap: "wrap",
          gap: 2,
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
          <ReceiptLongOutlinedIcon color="primary" />
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {t("reports.billingMis.title")}
          </Typography>
        </Box>
        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: 1 }}>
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
            error={Boolean(fromError)}
            helperText={fromError}
            slotProps={{
              inputLabel: { shrink: true },
              htmlInput: { min: EARLIEST_DATE, max: latestFrom || undefined },
            }}
            sx={{ width: 170, bgcolor: "background.paper" }}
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
            error={Boolean(toError)}
            helperText={toError}
            slotProps={{
              inputLabel: { shrink: true },
              htmlInput: { min: dateFrom || EARLIEST_DATE, max: businessToday || undefined },
            }}
            sx={{ width: 170, bgcolor: "background.paper" }}
          />
          <IconButton
            size="small"
            aria-label={t("common.refresh")}
            title={t("common.refresh")}
            onClick={() => setReload((n) => n + 1)}
            disabled={loading}
            sx={{ mt: 0.5 }}
          >
            <RefreshIcon fontSize="small" />
          </IconButton>
        </Box>
      </Box>

      <CardContent sx={{ p: 2.5 }}>
        {error ? (
          <Typography role="alert" sx={{ mb: 2, color: "error.main", fontSize: "0.875rem" }}>{error}</Typography>
        ) : null}
        <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "repeat(3, 1fr)" }, gap: 2 }}>
          <KpiTile
            label={t("reports.billingMis.netRevenue")}
            value={revenue ? formatINR(fromMoney(revenue.total_net_revenue)) : "—"}
            tint={TILES.revenue}
          />
          <KpiTile
            label={t("reports.billingMis.pendingInvoices")}
            value={pending ? String(pending.count) : "—"}
            note={allPending ? t("reports.billingMis.allDates", { value: String(allPending.count) }) : undefined}
            tint={TILES.pending}
          />
          <KpiTile
            label={t("reports.billingMis.balanceDue")}
            value={pending ? formatINR(fromMoney(pending.total_balance_due)) : "—"}
            note={
              allPending
                ? t("reports.billingMis.allDates", { value: formatINR(fromMoney(allPending.total_balance_due)) })
                : undefined
            }
            tint={TILES.due}
          />
        </Box>

        <Box sx={{ mt: 3, pt: 2, borderTop: 1, borderColor: "divider" }}>
          <Typography
            id="billing-mis-schemes"
            variant="caption"
            color="text.secondary"
            sx={{ fontWeight: 700, letterSpacing: 0.5, textTransform: "uppercase" }}
          >
            {t("reports.billingMis.schemeBreakdown")}
          </Typography>
          {schemes && schemes.lines.length > 0 ? (
            <div className="mt-2 overflow-x-auto">
              <table className="min-w-full border-collapse text-sm" aria-labelledby="billing-mis-schemes">
                <thead className="border-b border-border text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-2 pr-4 text-left">{t("reports.billingMis.col.scheme")}</th>
                    <th scope="col" className="px-4 py-2 text-right">{t("reports.billingMis.col.invoices")}</th>
                    <th scope="col" className="px-4 py-2 text-right">{t("reports.billingMis.col.netBilled")}</th>
                    <th scope="col" className="py-2 pl-4 text-right">{t("reports.billingMis.col.collected")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border tabular-nums">
                  {schemes.lines.map((line) => (
                    <tr key={line.scheme_code}>
                      <td className="py-2 pr-4 font-medium">{schemeLabel(line.scheme_code)}</td>
                      <td className="px-4 py-2 text-right">{line.invoice_count}</td>
                      <td className="px-4 py-2 text-right">{formatINR(fromMoney(line.net_billed))}</td>
                      <td className="py-2 pl-4 text-right">{formatINR(fromMoney(line.collected_total))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Typography>{loading ? t("reports.billingMis.loading") : t("reports.billingMis.emptySchemes")}</Typography>
          )}
        </Box>
      </CardContent>
    </Card>
  );
}
