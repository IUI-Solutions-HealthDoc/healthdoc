"use client";

import { useEffect, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import {
  COMMON_AUDIT_ACTIONS,
  COMMON_RESOURCE_TYPES,
} from "../constants";
import { formatDateTime } from "../lib/formatters";
import type { AuditLog } from "../types";
import { AuditActionChip } from "./AuditActionChip";

type Props = {
  rows: AuditLog[];
  total?: number;
  page?: number;
  pageSize?: number;
  onPageChange?: (page: number) => void;
  loading: boolean;
  query: string;
  action: string;
  resourceType: string;
  from?: string;
  to?: string;
  selectedKey: string | null;
  onQueryChange: (q: string) => void;
  onActionChange: (a: string) => void;
  onResourceTypeChange: (r: string) => void;
  /** From GET /audit/resource-types; falls back to COMMON_RESOURCE_TYPES while loading. */
  resourceTypes?: string[];
  onFromChange?: (v: string) => void;
  onToChange?: (v: string) => void;
  onSelect: (row: AuditLog) => void;
};

export function AuditLogListPanel({
  rows,
  total,
  page: controlledPage,
  pageSize: controlledPageSize,
  onPageChange,
  loading,
  query,
  action,
  resourceType,
  from,
  to,
  selectedKey,
  onQueryChange,
  onActionChange,
  onResourceTypeChange,
  resourceTypes = [],
  onFromChange,
  onToChange,
  onSelect,
}: Props) {
  const { t } = useLocale();
  const [localPage, setLocalPage] = useState(1);
  const serverPaginated = typeof onPageChange === "function";
  const pageSize = controlledPageSize ?? 25;

  // Reset to page 1 on filter or search change (uncontrolled fallback)
  useEffect(() => {
    if (!serverPaginated) setLocalPage(1);
  }, [query, action, resourceType, from, to, serverPaginated]);

  const totalCount = total ?? rows.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const currentPage = serverPaginated
    ? Math.min(controlledPage ?? 1, totalPages)
    : Math.min(localPage, totalPages);
  const paginatedRows = serverPaginated
    ? rows
    : rows.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const goToPage = (next: number) => {
    const clamped = Math.max(1, Math.min(totalPages, next));
    if (serverPaginated) onPageChange(clamped);
    else setLocalPage(clamped);
  };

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
        <Typography
          sx={{
            m: 0,
            fontSize: "1.0625rem",
            fontWeight: 700,
            color: meridian.textPrimary,
          }}
        >
          {t("audit.list.title")}
        </Typography>
        <Typography sx={{ m: 0, mt: 0.4, fontSize: "0.8125rem", color: meridian.textSecondary }}>
          {t("audit.list.subtitle", { count: totalCount })}
        </Typography>
      </Box>

      <Stack spacing={1.25} sx={{ px: 2.5, pb: 2 }}>
        <TextField
          size="small"
          placeholder={t("audit.list.searchPlaceholder")}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        <Stack direction="row" spacing={1}>
          <TextField
            select
            size="small"
            label={t("audit.list.action")}
            value={action}
            onChange={(e) => onActionChange(e.target.value)}
            fullWidth
          >
            <MenuItem value="all">{t("common.all")}</MenuItem>
            {COMMON_AUDIT_ACTIONS.map((a) => (
              <MenuItem key={a} value={a}>
                {a}
              </MenuItem>
            ))}
            <MenuItem value="delete_attempt">{t("audit.ui.deleteAttempt")}</MenuItem>
          </TextField>
          <TextField
            select
            size="small"
            label={t("audit.list.resource")}
            value={resourceType}
            onChange={(e) => onResourceTypeChange(e.target.value)}
            fullWidth
          >
            <MenuItem value="all">{t("common.all")}</MenuItem>
            {/* Served by GET /audit/resource-types, so the options are exactly
                the types this facility has rows for. The previous hand-kept
                list offered six, three of which matched nothing, while hiding
                the rest of the data — and needed a code change every time a
                model started auditing. COMMON_RESOURCE_TYPES is the fallback
                for the moment before the fetch resolves. */}
            {(resourceTypes.length > 0 ? resourceTypes : COMMON_RESOURCE_TYPES).map((r) => (
              <MenuItem key={r} value={r}>
                {r}
              </MenuItem>
            ))}
          </TextField>
        </Stack>
        {onFromChange && onToChange ? (
          <Stack direction="row" spacing={1}>
            <TextField
              size="small"
              type="date"
              label={t("audit.list.from")}
              value={from ?? ""}
              onChange={(e) => onFromChange(e.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              fullWidth
            />
            <TextField
              size="small"
              type="date"
              label={t("audit.list.to")}
              value={to ?? ""}
              onChange={(e) => onToChange(e.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              fullWidth
            />
          </Stack>
        ) : null}
      </Stack>

      <Box sx={{ flex: 1, overflow: "auto", borderTop: `1px solid rgb(0 31 84 / 0.08)` }}>
        {loading ? (
          <Typography sx={{ p: 2.5, color: meridian.textSecondary, fontSize: "0.875rem" }}>
            {t("common.loading")}
          </Typography>
        ) : rows.length === 0 ? (
          <Typography sx={{ p: 2.5, color: meridian.textSecondary, fontSize: "0.875rem" }}>
            {t("audit.list.noEntries")}
          </Typography>
        ) : (
          paginatedRows.map((row) => {
            const key = `${row.id}::${row.created_at}`;
            const selected = key === selectedKey;
            return (
              <Button
                key={key}
                data-testid="audit-log-row"
                onClick={() => onSelect(row)}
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
                    {row.resource_type}
                  </Typography>
                  <AuditActionChip action={row.action} />
                </Stack>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                  {row.user_display ?? row.user_id ?? "—"} · {formatDateTime(row.created_at)}
                </Typography>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                  {row.patient_uhid ?? row.patient_display ?? row.patient_id ?? t("audit.list.noPatient")} · {row.id}
                </Typography>
              </Button>
            );
          })
        )}
      </Box>

      {/* Pagination Footer */}
      {totalCount > pageSize && (
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            px: 2,
            py: 1.25,
            borderTop: `1px solid ${meridian.border}`,
            bgcolor: "#fafbfc",
          }}
        >
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, fontWeight: 500 }}>
            {t("audit.list.pageOf", { current: currentPage, total: totalPages })}
          </Typography>
          <Stack direction="row" spacing={1}>
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() => goToPage(currentPage - 1)}
              style={{
                padding: "4px 10px",
                fontSize: "0.75rem",
                fontWeight: 600,
                borderRadius: "6px",
                border: `1px solid ${meridian.border}`,
                backgroundColor: "#fff",
                color: meridian.textPrimary,
                cursor: currentPage <= 1 ? "not-allowed" : "pointer",
                opacity: currentPage <= 1 ? 0.5 : 1,
              }}
            >
              {t("common.previous")}
            </button>
            <button
              type="button"
              disabled={currentPage >= totalPages}
              onClick={() => goToPage(currentPage + 1)}
              style={{
                padding: "4px 10px",
                fontSize: "0.75rem",
                fontWeight: 600,
                borderRadius: "6px",
                border: `1px solid ${meridian.border}`,
                backgroundColor: "#fff",
                color: meridian.textPrimary,
                cursor: currentPage >= totalPages ? "not-allowed" : "pointer",
                opacity: currentPage >= totalPages ? 0.5 : 1,
              }}
            >
              {t("common.next")}
            </button>
          </Stack>
        </Box>
      )}
    </Box>
  );
}
