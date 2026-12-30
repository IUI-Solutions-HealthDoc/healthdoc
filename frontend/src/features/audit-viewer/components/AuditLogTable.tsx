"use client";

import { Fragment, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { TablePager } from "@/components/tables/TablePager";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { AUDIT_ACTION_LABELS, COMMON_AUDIT_ACTIONS, COMMON_RESOURCE_TYPES } from "../constants";
import { auditRowKey, formatDay, formatTime, resourceLabel, truncateHash } from "../lib/formatters";
import type { AuditLog, AuditLogFilters } from "../types";
import { AuditActionChip } from "./AuditActionChip";
import { AuditEntryModal } from "./AuditEntryModal";
import { LogDateFields, LogDateShortcuts } from "./LogDateRange";
import { SealMark } from "./SealMark";

type Props = {
  rows: AuditLog[];
  total: number;
  loading: boolean;
  filters: AuditLogFilters;
  onChange: (next: Partial<AuditLogFilters>) => void;
  /** From GET /audit/resource-types; falls back to COMMON_RESOURCE_TYPES while loading. */
  resourceTypes: string[];
};

const COLUMNS: MessageKey[] = [
  "audit.col.time",
  "consent.user",
  "audit.list.action",
  "audit.list.resource",
  "common.patient",
  "audit.col.recordId",
  "audit.col.seal",
];

/** "Rajesh Agarwal (sd.admin)" on two lines: the name, then the login. */
function Actor({ row }: { row: AuditLog }) {
  const shown = row.user_display ?? row.user_id ?? "—";
  const parts = /^(.*) \(([^()]+)\)$/.exec(shown);
  if (!parts) return <span className="break-words">{shown}</span>;
  return (
    <>
      <span className="block break-words">{parts[1]}</span>
      <span className="block text-xs text-muted-foreground">{parts[2]}</span>
    </>
  );
}

export function AuditLogTable({ rows, total, loading, filters, onChange, resourceTypes }: Props) {
  const { t, locale } = useLocale();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const openIndex = rows.findIndex((row) => auditRowKey(row.id, row.created_at) === openKey);
  const open = openIndex >= 0 ? rows[openIndex]! : null;
  const show = (index: number) => {
    const row = rows[index];
    if (row) setOpenKey(auditRowKey(row.id, row.created_at));
  };
  const filtered = Boolean(
    filters.query || filters.from || filters.to || filters.action !== "all" || filters.resource_type !== "all",
  );

  return (
    <Stack spacing={1.5}>
      <Stack direction="row" useFlexGap sx={{ gap: 1.25, flexWrap: "wrap", alignItems: "flex-start" }}>
        <TextField
          size="small"
          label={t("common.search")}
          placeholder={t("audit.list.searchPlaceholder")}
          value={filters.query ?? ""}
          onChange={(e) => onChange({ query: e.target.value })}
          slotProps={{ inputLabel: { shrink: true } }}
          sx={{ flex: "1 1 260px" }}
        />
        <TextField
          select
          size="small"
          label={t("audit.list.action")}
          value={filters.action}
          onChange={(e) => onChange({ action: e.target.value })}
          sx={{ width: 170 }}
        >
          <MenuItem value="all">{t("common.all")}</MenuItem>
          {COMMON_AUDIT_ACTIONS.map((action) => (
            <MenuItem key={action} value={action}>
              {AUDIT_ACTION_LABELS[action] ?? action}
            </MenuItem>
          ))}
        </TextField>
        {/* The options are the types this facility has entries for, so every
            one of them matches something. */}
        <TextField
          select
          size="small"
          label={t("audit.list.resource")}
          value={filters.resource_type}
          onChange={(e) => onChange({ resource_type: e.target.value })}
          sx={{ width: 190 }}
        >
          <MenuItem value="all">{t("common.all")}</MenuItem>
          {(resourceTypes.length > 0 ? resourceTypes : COMMON_RESOURCE_TYPES)
            .map((type) => ({ type, label: resourceLabel(type) }))
            .sort((a, b) => a.label.localeCompare(b.label))
            .map(({ type, label }) => (
              <MenuItem key={type} value={type}>
                {label}
              </MenuItem>
            ))}
        </TextField>
        <LogDateFields from={filters.from} to={filters.to} onChange={onChange} />
        <Button
          variant="outlined"
          disabled={!filtered}
          onClick={() =>
            onChange({ query: "", action: "all", resource_type: "all", from: undefined, to: undefined })
          }
          sx={{ textTransform: "none", height: 40 }}
        >
          {t("common.clear")}
        </Button>
      </Stack>
      <LogDateShortcuts from={filters.from} to={filters.to} onChange={onChange} />
      <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
        {t("audit.list.subtitle", { count: total })}
      </Typography>

      <Box sx={{ borderRadius: "16px", border: `1px solid ${meridian.border}`, bgcolor: meridian.surface, overflow: "hidden" }}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="bg-muted text-xs text-muted-foreground">
              <tr>
                {COLUMNS.map((key) => (
                  <th key={key} scope="col" className="px-4 py-2.5 font-semibold">
                    {t(key)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={COLUMNS.length} className="px-4 py-10 text-center text-muted-foreground">
                    {loading ? t("common.loading") : t("audit.list.noEntries")}
                  </td>
                </tr>
              ) : (
                rows.map((row, index) => {
                  const day = formatDay(row.created_at, locale);
                  const newDay = index === 0 || day !== formatDay(rows[index - 1]!.created_at, locale);
                  return (
                    <Fragment key={auditRowKey(row.id, row.created_at)}>
                      {newDay ? (
                        <tr className="border-t border-border bg-muted/50">
                          <th colSpan={COLUMNS.length} scope="colgroup" className="px-4 py-1.5 text-xs font-semibold">
                            {day}
                          </th>
                        </tr>
                      ) : null}
                      <tr
                        data-testid="audit-log-row"
                        onClick={() => show(index)}
                        className={`cursor-pointer border-t border-border/60 align-top hover:bg-muted/40 ${loading ? "opacity-60" : ""}`}
                      >
                        <td className="whitespace-nowrap px-4 py-2.5">
                          {/* The row takes a click anywhere; this is the way in for the keyboard. */}
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              show(index);
                            }}
                            className="font-medium underline-offset-2 hover:underline focus-visible:underline"
                          >
                            {formatTime(row.created_at, locale)}
                          </button>
                        </td>
                        <td className="px-4 py-2.5"><Actor row={row} /></td>
                        <td className="px-4 py-2.5"><AuditActionChip action={row.action} /></td>
                        <td className="px-4 py-2.5">{resourceLabel(row.resource_type)}</td>
                        <td className="px-4 py-2.5">{row.patient_uhid ?? row.patient_display ?? "—"}</td>
                        <td className="px-4 py-2.5 font-mono text-xs text-muted-foreground" title={row.id}>
                          {truncateHash(row.id, 8, 4)}
                        </td>
                        <td className="px-4 py-2.5"><SealMark sealed={Boolean(row.entry_hash)} /></td>
                      </tr>
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <TablePager
          count={total}
          page={filters.page - 1}
          rowsPerPage={filters.page_size}
          rowsPerPageOptions={[25, 50, 100]}
          onPageChange={(page) => onChange({ page: page + 1 })}
          onRowsPerPageChange={(page_size) => onChange({ page_size })}
        />
      </Box>

      <AuditEntryModal
        entry={open}
        onClose={() => setOpenKey(null)}
        onPrevious={openIndex > 0 ? () => show(openIndex - 1) : undefined}
        onNext={openIndex >= 0 && openIndex < rows.length - 1 ? () => show(openIndex + 1) : undefined}
      />
    </Stack>
  );
}
