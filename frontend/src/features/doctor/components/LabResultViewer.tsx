"use client";

import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { meridian } from "@/styles/theme";
import type { LabResult } from "../types";
import { useLocale } from "@/lib/i18n";

const headCellSx = {
  fontSize: "0.6875rem",
  fontWeight: 700,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: meridian.textSecondary,
  py: 1,
  px: 1.5,
  borderBottom: `1px solid ${meridian.border}`,
  textAlign: "left",
} as const;

const cellSx = {
  fontSize: "0.8125rem",
  py: 1.15,
  px: 1.5,
  borderBottom: `1px solid ${meridian.border}`,
} as const;

/** Nested objects/arrays are shown as JSON rather than guessed at. */
function renderValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export interface LabResultViewerProps {
  result: LabResult;
}

/**
 * Renders whatever the lab actually sent.
 *
 * `result_data` is `jsonb` with no agreed inner shape, so this deliberately does
 * NOT parse values, compare them to reference ranges, or decide what is
 * critical. Deriving a critical flag from an unspecified payload would be a
 * guess presented as a clinical judgement.
 */
type EvaluatedAnalyte = {
  value: unknown;
  unit?: string | null;
  flag?: string;
  analyte_name?: string;
  reference_low?: number | null;
  reference_high?: number | null;
  delta_pct?: number | null;
  delta_warning?: boolean;
};

function flagBadgeStyle(flag?: string): { bg: string; fg: string; label: string } | null {
  if (!flag || flag === "normal") return null;
  if (flag.startsWith("critical")) {
    return { bg: "#fee2e2", fg: "#b91c1c", label: flag === "critical_low" ? "CRITICAL L" : "CRITICAL H" };
  }
  if (flag === "abnormal_low") return { bg: "#fef3c7", fg: "#92400e", label: "L" };
  if (flag === "abnormal_high") return { bg: "#fef3c7", fg: "#92400e", label: "H" };
  return { bg: "#e2e8f0", fg: "#334155", label: flag.toUpperCase() };
}

function formatRange(low?: number | null, high?: number | null): string {
  if (low == null && high == null) return "—";
  if (low != null && high != null) return `${low} – ${high}`;
  return low != null ? `≥ ${low}` : `≤ ${high}`;
}

export function LabResultViewer({ result }: LabResultViewerProps) {
  const { t } = useLocale();
  const raw = result.result_data ?? {};
  const structuredMap =
    raw._analytes && typeof raw._analytes === "object" && !Array.isArray(raw._analytes)
      ? (raw._analytes as Record<string, EvaluatedAnalyte>)
      : null;
  const structuredEntries = structuredMap ? Object.entries(structuredMap) : [];
  const plainEntries = Object.entries(raw).filter(([k]) => !k.startsWith("_"));

  return (
    <Stack spacing={2}>
      {structuredEntries.length > 0 ? (
        <Box sx={{ overflowX: "auto" }}>
          <Box component="table" sx={{ width: "100%", borderCollapse: "collapse", minWidth: 480 }}>
            <Box component="thead">
              <Box component="tr">
                <Box component="th" sx={headCellSx}>{t("doctor.ui.analyte")}</Box>
                <Box component="th" sx={{ ...headCellSx, textAlign: "right" }}>{t("common.ui.result")}</Box>
                <Box component="th" sx={headCellSx}>{t("lab.col.unit")}</Box>
                <Box component="th" sx={headCellSx}>{t("lab.col.referenceRange")}</Box>
                <Box component="th" sx={headCellSx}>{t("lab.col.flag")}</Box>
              </Box>
            </Box>
            <Box component="tbody">
              {structuredEntries.map(([code, info]) => {
                const badge = flagBadgeStyle(info.flag);
                return (
                  <Box component="tr" key={code}>
                    <Box component="td" sx={{ ...cellSx, fontWeight: 500 }}>
                      {info.analyte_name ?? code}
                    </Box>
                    <Box
                      component="td"
                      sx={{ ...cellSx, textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}
                    >
                      {renderValue(info.value)}
                    </Box>
                    <Box component="td" sx={{ ...cellSx, color: meridian.textSecondary }}>
                      {info.unit ?? "—"}
                    </Box>
                    <Box component="td" sx={{ ...cellSx, color: meridian.textSecondary, fontVariantNumeric: "tabular-nums" }}>
                      {formatRange(info.reference_low, info.reference_high)}
                    </Box>
                    <Box component="td" sx={cellSx}>
                      {badge ? (
                        <Box
                          component="span"
                          sx={{
                            display: "inline-block",
                            px: 0.9,
                            py: 0.2,
                            borderRadius: "999px",
                            fontSize: "0.6875rem",
                            fontWeight: 700,
                            backgroundColor: badge.bg,
                            color: badge.fg,
                          }}
                        >
                          {badge.label}
                        </Box>
                      ) : (
                        <Typography component="span" sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                          Normal
                        </Typography>
                      )}
                      {info.delta_warning && info.delta_pct != null ? (
                        <Typography
                          component="span"
                          sx={{ ml: 1, fontSize: "0.6875rem", fontWeight: 600, color: "#b45309" }}
                        >
                          Δ {info.delta_pct > 0 ? `+${info.delta_pct}%` : `${info.delta_pct}%`}
                        </Typography>
                      ) : null}
                    </Box>
                  </Box>
                );
              })}
            </Box>
          </Box>
        </Box>
      ) : plainEntries.length === 0 ? (
        <Typography sx={{ fontSize: "0.875rem", color: meridian.textSecondary }}>{t("doctor.ui.theLabReturnedNoResultValues")}</Typography>
      ) : (
        <Box sx={{ overflowX: "auto" }}>
          <Box component="table" sx={{ width: "100%", borderCollapse: "collapse", minWidth: 420 }}>
            <Box component="thead">
              <Box component="tr">
                <Box component="th" sx={headCellSx}>{t("doctor.ui.analyte")}</Box>
                <Box component="th" sx={{ ...headCellSx, textAlign: "right" }}>{t("common.ui.result")}</Box>
              </Box>
            </Box>
            <Box component="tbody">
              {plainEntries.map(([key, value]) => (
                <Box component="tr" key={key}>
                  <Box component="td" sx={{ ...cellSx, fontWeight: 500 }}>
                    {key}
                  </Box>
                  <Box
                    component="td"
                    sx={{ ...cellSx, textAlign: "right", fontVariantNumeric: "tabular-nums" }}
                  >
                    {renderValue(value)}
                  </Box>
                </Box>
              ))}
            </Box>
          </Box>
        </Box>
      )}

      {result.remarks && (
        <Box
          sx={{
            px: 1.5,
            py: 1.25,
            borderRadius: "12px",
            border: `1px solid ${meridian.border}`,
            backgroundColor: meridian.muted,
          }}
        >
          <Typography sx={{ ...headCellSx, px: 0, py: 0, borderBottom: "none", mb: 0.5 }}>{t("doctor.ui.labRemarks")}</Typography>
          <Typography sx={{ fontSize: "0.8125rem" }}>{result.remarks}</Typography>
        </Box>
      )}
    </Stack>
  );
}
