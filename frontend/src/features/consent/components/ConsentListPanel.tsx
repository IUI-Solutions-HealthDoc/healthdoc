"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { StatusChip } from "@/components/ui/StatusChip";
import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import {
  CONSENT_STATUSES,
  consentChannelLabel,
  consentPurposeLabel,
  consentStatusLabel,
} from "../i18nLabels";
import { formatDate } from "../lib/formatters";
import type { ConsentRecord, ConsentStatus } from "../types";

type Props = {
  rows: ConsentRecord[];
  loading: boolean;
  query: string;
  status: ConsentStatus | "all";
  selectedId: string | null;
  onQueryChange: (q: string) => void;
  onStatusChange: (s: ConsentStatus | "all") => void;
  onSelect: (id: string) => void;
  /** The patient this list belongs to. The records carry only patient_id,
   *  and a raw UUID is not something the desk can read (QA 15 Dec 2026). */
  patientName?: string;
  patientUhid?: string | null;
};

export function ConsentListPanel({
  rows,
  loading,
  query,
  status,
  selectedId,
  onQueryChange,
  onStatusChange,
  onSelect,
  patientName,
  patientUhid,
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
      }}
    >
      <Box sx={{ px: 2.5, pt: 2.25, pb: 1.75 }}>
        <Typography sx={{ m: 0, fontSize: "1.0625rem", fontWeight: 700, color: meridian.textPrimary }}>
          {t("consent.records")}
        </Typography>
        <Typography sx={{ m: 0, mt: 0.4, fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("consent.ui.openARecordToReviewIts")}</Typography>
      </Box>

      <Stack spacing={1.25} sx={{ px: 2.5, pb: 2 }}>
        <TextField
          size="small"
          placeholder={t("consent.searchPlaceholder")}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        <TextField
          select
          size="small"
          label={t("common.status")}
          value={status}
          onChange={(e) => onStatusChange(e.target.value as ConsentStatus | "all")}
        >
          <MenuItem value="all">{t("common.all")}</MenuItem>
          {CONSENT_STATUSES.map((s) => (
            <MenuItem key={s} value={s}>
              {consentStatusLabel(t, s)}
            </MenuItem>
          ))}
        </TextField>
      </Stack>

      <Box sx={{ flex: 1, overflow: "auto", borderTop: `1px solid rgb(0 31 84 / 0.08)` }}>
        {loading ? (
          <Typography sx={{ p: 2.5, color: meridian.textSecondary, fontSize: "0.875rem" }}>
            {t("common.loading")}
          </Typography>
        ) : rows.length === 0 ? (
          <Typography sx={{ p: 2.5, color: meridian.textSecondary, fontSize: "0.875rem" }}>
            {t("consent.noRecords")}
          </Typography>
        ) : (
          rows.map((row) => {
            const selected = row.id === selectedId;
            return (
              <Button
                key={row.id}
                onClick={() => onSelect(row.id)}
                sx={{
                  display: "block",
                  width: "100%",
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
                <Stack direction="row" sx={{ justifyContent: "space-between", gap: 1, mb: 0.5 }}>
                  <Typography sx={{ fontWeight: 700, fontSize: "0.875rem", color: meridian.textPrimary }}>
                    {row.patient?.name ?? patientName ?? t("consent.unnamedPatient")}
                  </Typography>
                  <StatusChip status={row.status} label={consentStatusLabel(t, row.status)} />
                </Stack>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                  {consentPurposeLabel(t, row.purpose_code, row.purpose_label)} · {consentChannelLabel(t, row.channel)}
                </Typography>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                  {row.patient?.uhid ?? patientUhid ? `${row.patient?.uhid ?? patientUhid} · ` : ""}{t("consent.granted")} {formatDate(row.granted_at)}
                  {row.expires_at ? ` · ${t("consent.expires")} ${formatDate(row.expires_at)}` : ` · ${t("consent.noExpiry")}`}
                </Typography>
              </Button>
            );
          })
        )}
      </Box>
    </Box>
  );
}
