"use client";

import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { DataTable, type DataTableColumn } from "@/components/tables/DataTable";
import { StatusChip } from "@/components/ui/StatusChip";
import { useLocale, translate } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { FILE_ACCESS_ACTION_LABELS } from "../constants";
import { formatDateTime } from "../lib/formatters";
import type { FileAccessAction, FileAccessFilters, FileAccessLog } from "../types";
import { LogDateFields, LogDateShortcuts } from "./LogDateRange";

type Props = {
  rows: FileAccessLog[];
  total: number;
  loading: boolean;
  filters: FileAccessFilters;
  onChange: (next: Partial<FileAccessFilters>) => void;
};

export function FileAccessLogPanel({ rows, total, loading, filters, onChange }: Props) {
  const { t, locale } = useLocale();
  const columns: DataTableColumn<FileAccessLog>[] = [
    {
      key: "accessed_at",
      label: translate("consent.accessed"),
      render: (r) => formatDateTime(r.accessed_at, locale),
    },
    {
      key: "file_name",
      label: translate("audit.msg.file"),
      wrap: true,
      render: (r) => r.file_name ?? r.file_id,
    },
    {
      key: "user_display",
      label: translate("consent.user"),
      wrap: true,
      render: (r) => r.user_display ?? r.user_id ?? "—",
    },
    {
      key: "action",
      label: translate("receptionist.action"),
      render: (r) => (
        <StatusChip status={r.action} label={FILE_ACCESS_ACTION_LABELS[r.action]} />
      ),
    },
    {
      key: "ip_address",
      label: "IP",
      render: (r) => r.ip_address ?? "—",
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
        <Typography sx={{ m: 0, fontSize: "1.0625rem", fontWeight: 700, color: meridian.textPrimary }}>{t("audit.ui.fileAccessLog")}</Typography>
        <Typography sx={{ m: 0, mt: 0.4, fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("audit.ui.reviewUploadsViewsDownloadsAndBlocked")}</Typography>
      </Box>

      <Stack spacing={1.25} sx={{ px: 2.5, pb: 2 }}>
        <Stack direction="row" useFlexGap sx={{ gap: 1.25, flexWrap: "wrap", alignItems: "flex-start" }}>
          <TextField
            size="small"
            label={t("common.search")}
            placeholder={t("audit.fileAccess.searchPlaceholder")}
            value={filters.query ?? ""}
            onChange={(e) => onChange({ query: e.target.value })}
            slotProps={{ inputLabel: { shrink: true } }}
            sx={{ flex: "1 1 260px" }}
          />
          <TextField
            select
            size="small"
            label={t("receptionist.action")}
            value={filters.action}
            onChange={(e) => onChange({ action: e.target.value as FileAccessAction | "all" })}
            sx={{ width: 170 }}
          >
            <MenuItem value="all">{t("common.all")}</MenuItem>
            {(Object.keys(FILE_ACCESS_ACTION_LABELS) as FileAccessAction[]).map((a) => (
              <MenuItem key={a} value={a}>
                {FILE_ACCESS_ACTION_LABELS[a]}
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
        emptyMessage={t("audit.fileAccess.empty")}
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
