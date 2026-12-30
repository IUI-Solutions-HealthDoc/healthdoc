"use client";

import { useEffect, useMemo, useState } from "react";
import AccessTimeOutlinedIcon from "@mui/icons-material/AccessTimeOutlined";
import CurrencyRupeeOutlinedIcon from "@mui/icons-material/CurrencyRupeeOutlined";
import EmergencyOutlinedIcon from "@mui/icons-material/EmergencyOutlined";
import HotelOutlinedIcon from "@mui/icons-material/HotelOutlined";
import HowToRegOutlinedIcon from "@mui/icons-material/HowToRegOutlined";
import LocalHospitalOutlinedIcon from "@mui/icons-material/LocalHospitalOutlined";
import RefreshOutlinedIcon from "@mui/icons-material/RefreshOutlined";
import ScienceOutlinedIcon from "@mui/icons-material/ScienceOutlined";
import WarningAmberOutlinedIcon from "@mui/icons-material/WarningAmberOutlined";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";

import { ExportButton, type ExportFormat } from "@/components/ui/ExportButton";
import { MetricCard } from "@/components/ui/MetricCard";
import { toast } from "@/components/ui/toast";
import { getFacilityCapabilities } from "@/features/admin/api";
import type { FacilityCapabilities } from "@/features/admin/types";
import { localToday } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { formatKpiValue, kpiGoodDirection, kpiSnapshotToMetricCardProps, kpiLabel, kpiUnit } from "@/lib/kpi";
import { useAuth } from "@/providers/auth-provider";
import { meridian } from "@/styles/theme";

import { produceKpis } from "../api";
import { KPI_SERIES_COLORS, PERIOD_OPTIONS } from "../constants";
import { KPI_PERIOD_MESSAGE_KEYS } from "../lib/periodLabels";
import { useKpis } from "../hooks";
import { visibleKpiCodes } from "../lib/capabilitiesFilter";
import {
  deltaVsPrior,
  downloadTextFile,
  formatPeriodShort,
  formatWindowRange,
  inclusiveDayCount,
  latestByCode,
  periodWindowLabel,
  pivotForChart,
  snapshotsToCsv,
} from "../lib/kpiView";
import type { CoreKpiCode, KpiPeriod } from "../types";
import { KpiLatestTable } from "./KpiLatestTable";
import { KpiSparklineCard } from "./KpiSparklinePanel";
import { KpiSummaryBar } from "./KpiSummaryBar";
import { KpiTrendChart } from "./KpiTrendChart";
import "../mis-print.css";

const KPI_ICONS: Record<CoreKpiCode, React.ReactNode> = {
  OPD_REGISTRATIONS: <HowToRegOutlinedIcon />,
  OPD_VISITS: <LocalHospitalOutlinedIcon />,
  OPD_AVG_WAIT_MINS: <AccessTimeOutlinedIcon />,
  ED_CENSUS: <EmergencyOutlinedIcon />,
  ED_LWBS_RATE: <WarningAmberOutlinedIcon />,
  BED_OCCUPANCY_RATE: <HotelOutlinedIcon />,
  LAB_TURNAROUND_HOURS: <ScienceOutlinedIcon />,
  REVENUE_COLLECTED: <CurrencyRupeeOutlinedIcon />,
};

function isoDateDaysAgo(daysAgo: number): string {
  const now = new Date();
  const target = new Date(now.getTime() - daysAgo * 86_400_000);
  return localToday(target);
}

export function MisDashboard() {
  const { t } = useLocale();
  const { user } = useAuth();
  const canProduce = Boolean(
    user?.roles?.some((r) => r === "admin" || r === "supervisor") ||
      user?.role === "admin" ||
      user?.role === "supervisor",
  );

  const formatDeltaLabel = (diff: number, code: CoreKpiCode): string => {
    const abs = Math.abs(diff);
    const rawUnit = kpiUnit(code);
    const unit =
      code === "OPD_AVG_WAIT_MINS"
        ? ` ${t("reports.reception.minSuffix")}`
        : rawUnit === "%"
          ? "%"
          : rawUnit
            ? ` ${rawUnit}`
            : "";
    const sign = diff > 0 ? "+" : diff < 0 ? "−" : "";
    const isCount =
      code === "OPD_REGISTRATIONS" ||
      code === "OPD_VISITS" ||
      code === "ED_CENSUS" ||
      code === "REVENUE_COLLECTED";
    const formatted = isCount ? formatKpiValue(Math.round(abs), code) : abs.toFixed(abs >= 10 ? 0 : 1);
    return t("reports.kpi.deltaVsPrior", { sign, formatted, unit });
  };
  const {
    items,
    periodStart,
    periodEnd,
    loading,
    error,
    period,
    setPeriod,
    customFrom,
    customTo,
    setCustomFrom,
    setCustomTo,
    refresh,
  } = useKpis("7d");
  const [focusCode, setFocusCode] = useState<CoreKpiCode | null>(null);
  const [capabilities, setCapabilities] = useState<FacilityCapabilities | null>(null);
  const [recalculating, setRecalculating] = useState(false);
  const customRangeInvalid = Boolean(customFrom && customTo && customFrom > customTo);

  const handleRecalculate = async () => {
    if (customRangeInvalid) return;
    setRecalculating(true);
    try {
      const today = localToday();
      const targetStart =
        period === "custom" && customFrom
          ? customFrom
          : period === "today"
            ? today
            : period === "7d"
              ? isoDateDaysAgo(6)
              : isoDateDaysAgo(29);
      const targetEnd = period === "custom" && customTo ? customTo : today;
      const res = await produceKpis({
        period_start: targetStart,
        period_end: targetEnd,
        granularity: "daily",
      });
      toast.success(
        t("reports.kpi.recalcSuccess", { count: res.snapshots_created }),
      );
      await refresh();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("reports.kpi.recalcError"),
      );
    } finally {
      setRecalculating(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    // No argument: capabilities are the caller's own facility, from the token.
    void getFacilityCapabilities().then((caps) => {
      if (!cancelled) setCapabilities(caps);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const tileCodes = useMemo(() => visibleKpiCodes(capabilities), [capabilities]);

  const latest = useMemo(() => latestByCode(items), [items]);
  const chartCodes = useMemo(
    () => (focusCode ? ([focusCode] as const) : tileCodes),
    [focusCode, tileCodes],
  );
  const chartData = useMemo(
    () => pivotForChart(items, chartCodes),
    [items, chartCodes],
  );
  const sparkDataAll = useMemo(() => pivotForChart(items, tileCodes), [items, tileCodes]);
  const windowLabel = useMemo(
    () => formatWindowRange(periodStart, periodEnd) ?? periodWindowLabel(items),
    [periodStart, periodEnd, items],
  );
  const expectedDays = useMemo(
    () => inclusiveDayCount(periodStart, periodEnd),
    [periodStart, periodEnd],
  );
  const dayCount = useMemo(() => {
    const days = new Set(items.map((r) => r.period_start));
    return days.size;
  }, [items]);

  const handlePeriod = (_: React.MouseEvent<HTMLElement>, next: KpiPeriod | null) => {
    if (!next) return;
    // Custom starts from the days on screen, not from two empty boxes beside them.
    if (next === "custom") {
      setCustomFrom((current) => current || periodStart || localToday());
      setCustomTo((current) => current || periodEnd || localToday());
    }
    setPeriod(next);
  };

  const handleExport = async (format: ExportFormat) => {
    if (items.length === 0) {
      toast.error(t("reports.kpi.exportNothing"));
      return;
    }
    if (format === "pdf") {
      window.print();
      return;
    }
    const csv = snapshotsToCsv(items);
    const stamp = localToday();
    downloadTextFile(
      `kpi_snapshots_${period}_${stamp}.csv`,
      csv,
      "text/csv;charset=utf-8",
    );
    if (format === "csv") toast.success(t("reports.kpi.csvDownloaded"));
    else toast.success(t("reports.kpi.csvExcel"));
  };

  return (
    <Box
      id="mis-print-root"
      sx={{
        display: "flex",
        flexDirection: "column",
        gap: 2.5,
        pb: 2,
      }}
    >
      {/* Hero header */}
      <Box
        sx={{
          position: "relative",
          // "hidden" can still be scrolled sideways by the browser, which cut
          // off the first letters of the title.
          overflow: "clip",
          borderRadius: "20px",
          border: `1px solid ${meridian.border}`,
          background: `linear-gradient(135deg, #001f54 0%, #0a3a6e 48%, #1a5678 100%)`,
          boxShadow: "0 12px 40px rgb(0 31 84 / 0.18)",
          px: { xs: 2.5, md: 3.5 },
          py: { xs: 2.5, md: 3 },
          color: "#fff",
        }}
      >
        <Box
          aria-hidden
          sx={{
            position: "absolute",
            right: -40,
            top: -60,
            width: 220,
            height: 220,
            borderRadius: "50%",
            background: "radial-gradient(circle, rgb(255 255 255 / 0.12) 0%, transparent 70%)",
            pointerEvents: "none",
          }}
        />
        <Stack
          direction={{ xs: "column", md: "row" }}
          spacing={2}
          sx={{
            position: "relative",
            justifyContent: "space-between",
            alignItems: { xs: "stretch", md: "flex-end" },
          }}
        >
          <Box sx={{ position: "relative", zIndex: 1, minWidth: 0 }}>
            <Typography
              sx={{
                m: 0,
                mb: 0.75,
                fontSize: "0.6875rem",
                fontWeight: 700,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: "rgba(255, 255, 255, 0.8)",
              }}
            >
              {t("reports.kpi.eyebrow")}
            </Typography>
            <Typography
              component="h2"
              sx={{
                m: 0,
                fontSize: { xs: "1.625rem", md: "1.875rem" },
                fontWeight: 700,
                letterSpacing: "-0.03em",
                lineHeight: 1.2,
                color: "#ffffff",
              }}
            >
              {t("reports.kpi.title")}
            </Typography>
            <Typography
              sx={{
                m: 0,
                mt: 0.75,
                maxWidth: 480,
                fontSize: "0.875rem",
                lineHeight: 1.5,
                color: "rgba(255, 255, 255, 0.88)",
              }}
            >
              {t("reports.kpi.subtitle")}
            </Typography>
          </Box>

          <Stack
            direction="row"
            useFlexGap
            sx={{ gap: 1.25, alignItems: "center", flexWrap: "wrap" }}
          >
            <ToggleButtonGroup
              exclusive
              size="small"
              value={period}
              onChange={handlePeriod}
              aria-label={t("reports.kpi.periodAria")}
              sx={{
                bgcolor: "rgb(255 255 255 / 0.1)",
                border: "1px solid rgb(255 255 255 / 0.22)",
                borderRadius: "12px",
                backdropFilter: "blur(8px)",
                "& .MuiToggleButton-root": {
                  border: 0,
                  px: 1.75,
                  color: "rgb(255 255 255 / 0.78)",
                  textTransform: "none",
                  fontWeight: 600,
                  fontSize: "0.8125rem",
                  "&.Mui-selected": {
                    bgcolor: "rgb(255 255 255 / 0.95)",
                    color: meridian.brandPrimary,
                    "&:hover": { bgcolor: "#fff" },
                  },
                  "&:hover": { bgcolor: "rgb(255 255 255 / 0.14)" },
                },
              }}
            >
              {PERIOD_OPTIONS.map((opt) => (
                <ToggleButton key={opt.value} value={opt.value}>
                  {t(KPI_PERIOD_MESSAGE_KEYS[opt.value])}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            {period === "custom" ? (
              <Stack
                direction="row"
                spacing={1}
                sx={{ width: { xs: "100%", sm: "auto" }, minWidth: 0, alignItems: "flex-end" }}
              >
                {([
                  { id: "kpi-from", label: t("reports.kpi.from"), value: customFrom, set: setCustomFrom, min: undefined, max: customTo || localToday() },
                  { id: "kpi-to", label: t("reports.kpi.to"), value: customTo, set: setCustomTo, min: customFrom || undefined, max: localToday() },
                ]).map((field) => (
                  // The name stands above its box. In MUI's border notch it was
                  // white text lying half on the white box and half on the banner.
                  <Box key={field.id} sx={{ minWidth: 0, flex: { xs: "1 1 0", sm: "0 1 160px" } }}>
                    <Box
                      component="label"
                      htmlFor={field.id}
                      sx={{ display: "block", mb: 0.5, fontSize: "0.75rem", fontWeight: 600, color: "rgb(255 255 255 / 0.88)" }}
                    >
                      {field.label}
                    </Box>
                    <TextField
                      id={field.id}
                      size="small"
                      type="date"
                      fullWidth
                      value={field.value}
                      onChange={(e) => field.set(e.target.value)}
                      error={customRangeInvalid}
                      slotProps={{ htmlInput: { min: field.min, max: field.max } }}
                      sx={{
                        "& .MuiInputBase-root": {
                          bgcolor: "rgb(255 255 255 / 0.95)",
                          borderRadius: "10px",
                          fontSize: "0.8125rem",
                        },
                      }}
                    />
                  </Box>
                ))}
              </Stack>
            ) : null}
            {canProduce ? (
              <Button
                size="small"
                variant="outlined"
                startIcon={<RefreshOutlinedIcon fontSize="small" />}
                disabled={recalculating || customRangeInvalid}
                onClick={() => void handleRecalculate()}
                sx={{
                  bgcolor: "rgb(255 255 255 / 0.14)",
                  color: "#ffffff",
                  borderColor: "rgb(255 255 255 / 0.35)",
                  textTransform: "none",
                  fontWeight: 700,
                  borderRadius: "10px",
                  "&:hover": {
                    bgcolor: "rgb(255 255 255 / 0.24)",
                    borderColor: "#ffffff",
                  },
                }}
              >
                {recalculating ? t("reports.kpi.recalculating") : t("reports.kpi.recalculate")}
              </Button>
            ) : null}
            <ExportButton
              onExport={handleExport}
              formats={["csv", "pdf"]}
              size="small"
              disabled={loading || items.length === 0}
              disabledReason={loading ? "Loading…" : t("reports.ui.noKpiSnapshotsInThisPeriod")}
              sx={{
                bgcolor: "rgb(255 255 255 / 0.95)",
                color: meridian.brandPrimary,
                borderColor: "transparent",
                fontWeight: 700,
                "&:hover": { bgcolor: "#fff", borderColor: "transparent" },
              }}
            />
          </Stack>
        </Stack>
      </Box>

      {error ? (
        <Typography sx={{ color: meridian.danger, fontSize: "0.875rem" }}>
          {error}
        </Typography>
      ) : null}

      <KpiSummaryBar
        period={period}
        windowLabel={windowLabel}
        snapshotCount={items.length}
        dayCount={dayCount}
        expectedDays={expectedDays}
        measureCount={tileCodes.length}
        focusCode={focusCode}
        onClearFocus={() => setFocusCode(null)}
      />

      {/* Metric tiles */}
      <Box
        sx={{
          display: "grid",
          gap: 2,
          gridTemplateColumns: {
            xs: "1fr",
            sm: "repeat(2, 1fr)",
            lg: "repeat(4, 1fr)",
          },
        }}
      >
        {tileCodes.map((code) => {
          const snap = latest[code];
          const selected = focusCode === code;
          const muted = focusCode != null && !selected;
          const accent = KPI_SERIES_COLORS[code];
          const props = snap
            ? kpiSnapshotToMetricCardProps(snap)
            : { label: kpiLabel(code), value: "—", unit: undefined };
          const delta = deltaVsPrior(items, code);
          return (
            <MetricCard
              key={code}
              {...props}
              icon={KPI_ICONS[code]}
              delta={
                delta
                  ? {
                      value: formatDeltaLabel(delta.value, code),
                      direction: delta.direction,
                      good: kpiGoodDirection(code),
                      label: t("reports.kpi.inWindow"),
                    }
                  : undefined
              }
              note={
                snap ? t("reports.kpi.valueOf", { date: formatPeriodShort(snap.period_start) }) : undefined
              }
              loading={loading}
              onClick={() =>
                setFocusCode((prev) => (prev === code ? null : code))
              }
              aria-pressed={selected}
              sx={{
                cursor: "pointer",
                opacity: muted ? 0.55 : 1,
                transform: selected ? "translateY(-3px)" : "none",
                borderColor: selected ? `${accent}55` : undefined,
                background: selected
                  ? `linear-gradient(165deg, #ffffff 0%, ${accent}10 100%)`
                  : undefined,
                boxShadow: selected
                  ? `0 0 0 1px ${accent}40, 0 8px 20px ${accent}22, 0 16px 36px rgb(0 31 84 / 0.08)`
                  : undefined,
                transition:
                  "opacity 180ms ease, transform 180ms ease, box-shadow 180ms ease, border-color 180ms ease, background 180ms ease",
                "&::before": {
                  width: selected ? 4 : 3,
                  opacity: selected ? 1 : muted ? 0.35 : 0.85,
                  background: selected
                    ? `linear-gradient(180deg, ${accent} 0%, ${accent}99 100%)`
                    : undefined,
                },
                "&:hover": {
                  opacity: 1,
                  transform: selected ? "translateY(-3px)" : "translateY(-2px)",
                  borderColor: selected ? `${accent}66` : "rgb(0 31 84 / 0.28)",
                  boxShadow: selected
                    ? `0 0 0 1px ${accent}50, 0 10px 24px ${accent}28, 0 18px 40px rgb(0 31 84 / 0.1)`
                    : "0 4px 12px rgb(0 31 84 / 0.08), 0 16px 32px rgb(0 31 84 / 0.08)",
                },
              }}
            />
          );
        })}
      </Box>

      <Typography sx={{ m: 0, fontSize: "0.75rem", color: meridian.textSecondary }}>
        {t("reports.kpi.tileHint")}
      </Typography>

      <KpiTrendChart
        data={chartData}
        codes={chartCodes}
        loading={loading}
        title={
          focusCode
            ? t("reports.kpi.trendFocused", { label: kpiLabel(focusCode) })
            : t("reports.kpi.trendCore")
        }
        description={
          focusCode ? t("reports.kpi.trendDescFocused") : t("reports.kpi.trendDescMulti")
        }
      />

      {/* Per-KPI sparklines when viewing all */}
      {!focusCode ? (
        <Box
          sx={{
            display: "grid",
            gap: 2,
            gridTemplateColumns: { xs: "1fr", md: "repeat(2, 1fr)" },
          }}
        >
          {tileCodes.map((code) => (
            <Box
              key={code}
              onClick={() => setFocusCode(code)}
              sx={{ cursor: "pointer", "&:hover": { opacity: 0.95 } }}
            >
              <KpiSparklineCard
                code={code}
                data={sparkDataAll}
                loading={loading}
              />
            </Box>
          ))}
        </Box>
      ) : null}

      <KpiLatestTable latest={latest} codes={tileCodes} loading={loading} />

    </Box>
  );
}
