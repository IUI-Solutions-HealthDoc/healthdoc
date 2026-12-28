"use client";

import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { DataTable, type DataTableColumn } from "@/components/tables/DataTable";
import { StatusChip } from "@/components/ui/StatusChip";
import { useLocale, translate, type MessageKey } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { ACCESS_CHANNEL_LABELS } from "../constants";
import { formatDateTime, resourceLabel } from "../lib/formatters";
import type { AccessChannel, ConsentFlag, DataAccessFilters, DataAccessLog } from "../types";
import { LogDateFields, LogDateShortcuts } from "./LogDateRange";

type Props = {
  rows: DataAccessLog[];
  total: number;
  loading: boolean;
  filters: DataAccessFilters;
  onChange: (next: Partial<DataAccessFilters>) => void;
};

const FLAG_LABELS: Record<ConsentFlag, MessageKey> = {
  consent_ok: "audit.dataAccess.consentOk",
  not_required: "audit.dataAccess.consentNotRequired",
  missing: "audit.dataAccess.noConsent",
  emergency: "audit.dataAccess.emergencyFlag",
};

export function DataAccessLogPanel({ rows, total, loading, filters, onChange }: Props) {
  const { t, locale } = useLocale();
  const columns: DataTableColumn<DataAccessLog>[] = [
    {
      key: "accessed_at",
      label: translate("consent.accessed"),
      render: (r) => formatDateTime(r.accessed_at, locale),
    },
    {
      key: "user_display",
      label: translate("consent.user"),
      wrap: true,
      render: (r) => {
        const actor = r.user_display ?? r.user_id ?? "—";
        return r.role ? `${actor} (${r.role})` : actor;
      },
    },
    {
      key: "patient_display",
      label: translate("common.patient"),
      wrap: true,
      render: (r) => r.patient_display ?? r.patient_id,
    },
    {
      key: "resource_type",
      label: translate("consent.resource"),
      wrap: true,
      render: (r) => (
        <>
          {resourceLabel(r.resource_type)}
          {r.resource_id ? (
            <span className="block font-mono text-xs text-muted-foreground" title={r.resource_id}>
              {r.resource_id.slice(0, 8)}…
            </span>
          ) : null}
        </>
      ),
    },
    {
      key: "purpose_code",
      label: translate("field.purpose"),
      wrap: true,
      render: (r) => (r.purpose_code ? resourceLabel(r.purpose_code) : "—"),
    },
    {
      key: "access_channel",
      label: translate("audit.dataAccess.channel"),
      render: (r) => (
        <StatusChip
          status={r.access_channel}
          label={ACCESS_CHANNEL_LABELS[r.access_channel]}
        />
      ),
    },
    {
      key: "emergency_access",
      label: translate("consent.flags"),
      wrap: true,
      render: (r) => {
        const consentLabel =
          r.consent_required === false
            ? t("audit.dataAccess.consentNotRequired")
            : r.consent_verified
              ? t("audit.dataAccess.consentOk")
              : t("audit.dataAccess.noConsent");
        const flags = [
          r.emergency_access ? t("audit.dataAccess.emergencyFlag") : null,
          consentLabel,
        ].filter(Boolean);
        return flags.join(" · ");
      },
    },
  ];

  return (
    <Box
      sx={{
        borderRadius: "16px",
        border: `1px solid ${meridian.border}`,
        background: `linear-gradient(180deg, ${meridian.surface} 0%, #fbfcfe 100%)`,
        boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
        overflow: "hidden",
      }}
    >
      <Box sx={{ px: 2.5, pt: 2.25, pb: 1.75 }}>
        <Typography sx={{ m: 0, fontSize: "1.0625rem", fontWeight: 700, color: meridian.textPrimary }}>{t("consent.dataAccessLog")}</Typography>
        <Typography sx={{ m: 0, mt: 0.4, fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("audit.dataAccess.subtitle")}</Typography>
      </Box>

      <Stack spacing={1.25} sx={{ px: 2.5, pb: 2 }}>
        <Stack direction="row" useFlexGap sx={{ gap: 1.25, flexWrap: "wrap", alignItems: "flex-start" }}>
          <TextField
            size="small"
            label={t("common.search")}
            placeholder={t("audit.dataAccess.searchPlaceholder")}
            value={filters.query ?? ""}
            onChange={(e) => onChange({ query: e.target.value })}
            slotProps={{ inputLabel: { shrink: true } }}
            sx={{ flex: "1 1 260px" }}
          />
          <TextField
            select
            size="small"
            label={t("audit.dataAccess.channel")}
            value={filters.access_channel}
            onChange={(e) => onChange({ access_channel: e.target.value as AccessChannel | "all" })}
            sx={{ width: 150 }}
          >
            <MenuItem value="all">{t("common.all")}</MenuItem>
            {(Object.keys(ACCESS_CHANNEL_LABELS) as AccessChannel[]).map((c) => (
              <MenuItem key={c} value={c}>
                {ACCESS_CHANNEL_LABELS[c]}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            size="small"
            label={t("consent.flags")}
            value={filters.flag}
            onChange={(e) => onChange({ flag: e.target.value as ConsentFlag | "all" })}
            sx={{ width: 170 }}
          >
            <MenuItem value="all">{t("common.all")}</MenuItem>
            {(Object.keys(FLAG_LABELS) as ConsentFlag[]).map((flag) => (
              <MenuItem key={flag} value={flag}>
                {t(FLAG_LABELS[flag])}
              </MenuItem>
            ))}
          </TextField>
          <LogDateFields from={filters.from} to={filters.to} onChange={onChange} />
        </Stack>
        <LogDateShortcuts from={filters.from} to={filters.to} onChange={onChange} />
      </Stack>

      <DataTable
        dense
        columns={columns}
        rows={rows}
        getRowId={(r) => r.id}
        loading={loading}
        emptyMessage={t("audit.dataAccess.empty")}
        page={filters.page - 1}
        rowsPerPage={filters.page_size}
        totalCount={total}
        onPageChange={(page) => onChange({ page: page + 1 })}
        onRowsPerPageChange={(page_size) => onChange({ page_size })}
        rowsPerPageOptions={[10, 25, 50]}
      />
    </Box>
  );
}
