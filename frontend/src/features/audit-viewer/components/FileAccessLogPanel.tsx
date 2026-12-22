"use client";

import { useEffect, useState } from "react";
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
import type { FileAccessAction, FileAccessLog } from "../types";

type Props = {
  rows: FileAccessLog[];
  loading: boolean;
  query: string;
  action: FileAccessAction | "all";
  onQueryChange: (q: string) => void;
  onActionChange: (a: FileAccessAction | "all") => void;
};

export function FileAccessLogPanel({
  rows,
  loading,
  query,
  action,
  onQueryChange,
  onActionChange,
}: Props) {
  const { t } = useLocale();
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(10);

  useEffect(() => {
    setPage(0);
  }, [query, action]);

  const paginatedRows = rows.slice(page * rowsPerPage, (page + 1) * rowsPerPage);
  const columns: DataTableColumn<FileAccessLog>[] = [
    {
      key: "accessed_at",
      label: translate("consent.accessed"),
      render: (r) => formatDateTime(r.accessed_at),
    },
    {
      key: "file_name",
      label: translate("audit.msg.file"),
      render: (r) => r.file_name ?? r.file_id,
    },
    {
      key: "user_display",
      label: translate("consent.user"),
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

      <Stack direction={{ xs: "column", sm: "row" }} spacing={1.25} sx={{ px: 2.5, pb: 2 }}>
        <TextField
          size="small"
          placeholder={t("audit.fileAccess.searchPlaceholder")}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          fullWidth
        />
        <TextField
          select
          size="small"
          label={t("receptionist.action")}
          value={action}
          onChange={(e) => onActionChange(e.target.value as FileAccessAction | "all")}
          sx={{ minWidth: 160 }}
        >
          <MenuItem value="all">{t("common.all")}</MenuItem>
          {(Object.keys(FILE_ACCESS_ACTION_LABELS) as FileAccessAction[]).map((a) => (
            <MenuItem key={a} value={a}>
              {FILE_ACCESS_ACTION_LABELS[a]}
            </MenuItem>
          ))}
        </TextField>
      </Stack>

      <DataTable
        columns={columns}
        rows={paginatedRows}
        getRowId={(r) => r.id}
        loading={loading}
        emptyMessage={t("audit.fileAccess.empty")}
        page={page}
        rowsPerPage={rowsPerPage}
        totalCount={rows.length}
        onPageChange={(p) => setPage(p)}
        onRowsPerPageChange={(r) => {
          setRowsPerPage(r);
          setPage(0);
        }}
        rowsPerPageOptions={[10, 25, 50]}
      />
    </Box>
  );
}
