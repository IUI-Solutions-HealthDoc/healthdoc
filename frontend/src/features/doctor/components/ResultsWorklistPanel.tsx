"use client";

import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { Search } from "lucide-react";

import { RefreshButton } from "@/components/common/RefreshButton";
import { Button } from "@/components/ui/Button";
import { DataTable, type DataTableColumn } from "@/components/tables/DataTable";
import { Badge, type BadgeVariant } from "@/components/ui/Badge";
import { StatusChip } from "@/components/ui/StatusChip";
import { meridian } from "@/styles/theme";
import { formatDateTime } from "../lib/formatters";
import { doctorPanelSx, doctorButtonSx } from "../panelSx";
import type { OrderPriority, ResultWorklistItem } from "../types";
import type { ResultsView } from "../api";
import { CriticalBadge } from "./CriticalBadge";
import { useLocale, translate } from "@/lib/i18n";

const PRIORITY_BADGE: Record<OrderPriority, BadgeVariant> = {
  routine: "secondary",
  urgent: "outline",
  stat: "destructive",
};

export interface ResultsWorklistPanelProps {
  items: ResultWorklistItem[];
  loading: boolean;
  /** The last read failed, so an empty list says nothing about results. */
  failed: boolean;
  onRefresh: () => void;
  filter: ResultsView;
  counts: { total: number; unread: number; critical: number };
  search: string;
  onSearchChange: (text: string) => void;
  /** The list on screen is narrowed by a search. */
  searching: boolean;
  page: number;
  rowsPerPage: number;
  total: number;
  onPageChange: (page: number) => void;
  onRowsPerPageChange: (rowsPerPage: number) => void;
  selectedId: string | null;
  onFilterChange: (f: ResultsView) => void;
  onSelect: (item: ResultWorklistItem) => void;
}

export function ResultsWorklistPanel({
  items,
  loading,
  failed,
  onRefresh,
  filter,
  counts,
  search,
  onSearchChange,
  searching,
  page,
  rowsPerPage,
  total,
  onPageChange,
  onRowsPerPageChange,
  selectedId,
  onFilterChange,
  onSelect,
}: ResultsWorklistPanelProps) {
  const { t } = useLocale();
  const filters: { value: ResultsView; label: string; count: number }[] = [
    { value: "all", label: t("common.all"), count: counts.total },
    { value: "unread", label: translate("doctor.ui.awaitingSignOff"), count: counts.unread },
    { value: "critical", label: translate("equipment.critical"), count: counts.critical },
  ];

  const columns: DataTableColumn<ResultWorklistItem>[] = [
    {
      key: "accession_number",
      label: translate("lab.col.accession"),
      width: 140,
      render: (row) => (
        <Box>
          <Typography sx={{ fontSize: "0.8125rem", fontWeight: 600, overflowWrap: "anywhere" }}>
            {row.accession_number}
          </Typography>
          <Typography sx={{ fontSize: "0.6875rem", color: meridian.textSecondary, overflowWrap: "anywhere" }}>
            {row.order_number}
          </Typography>
        </Box>
      ),
    },
    {
      key: "patient_name",
      label: translate("common.patient"),
      render: (row) => (
        <Box>
          <Typography sx={{ fontWeight: 600, fontSize: "0.875rem" }}>{row.patient_name}</Typography>
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
            {row.uhid}
          </Typography>
        </Box>
      ),
    },
    {
      key: "test_name",
      label: translate("doctor.msg.testStudy"),
      render: (row) => (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", gap: 0.75 }}>
          <Typography sx={{ fontSize: "0.875rem" }}>{row.test_name}</Typography>
          <Badge variant="outline">
            {row.order_type === "lab" ? t("doctor.orderType.lab") : (row.modality?.toUpperCase() ?? t("sidebar.radiology"))}
          </Badge>
          {row.priority !== "routine" && (
            <Badge variant={PRIORITY_BADGE[row.priority]}>{t(`doctor.orderPriority.${row.priority}`)}</Badge>
          )}
        </Stack>
      ),
    },
    {
      key: "result_status",
      label: translate("common.ui.result"),
      width: 150,
      render: (row) => (
        <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", flexWrap: "wrap", gap: 0.5 }}>
          {row.result_status ? (
            <StatusChip status={row.result_status} />
          ) : (
            <StatusChip status={row.status} />
          )}
          {row.is_critical && <CriticalBadge />}
          {row.cancel_reason ? (
            <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, overflowWrap: "anywhere" }}>
              {row.cancel_reason}
            </Typography>
          ) : null}
        </Stack>
      ),
    },
    {
      key: "reported_at",
      label: translate("nurse.msg.reported"),
      width: 135,
      render: (row) =>
        row.reported_at ? (
          <Box>
            <Typography sx={{ fontSize: "0.75rem" }}>{formatDateTime(row.reported_at)}</Typography>
            {row.review_status === "signed_off" ? (
              <Typography sx={{ fontSize: "0.6875rem", color: meridian.success, fontWeight: 600 }}>{t("doctor.ui.signedOff")}</Typography>
            ) : (
              <Typography sx={{ fontSize: "0.6875rem", color: meridian.warning, fontWeight: 600 }}>{t("doctor.ui.awaitingSignOff")}</Typography>
            )}
          </Box>
        ) : (
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>—</Typography>
        ),
    },
  ];

  return (
    <Box sx={{ ...doctorPanelSx, display: "flex", flexDirection: "column", gap: 2 }}>
      <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("doctor.ui.labAndRadiologyResultsForYour")}</Typography>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search aria-hidden className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
          <input
            type="search"
            autoComplete="off"
            aria-label={t("doctor.results.searchLabel")}
            placeholder={t("doctor.results.searchPlaceholder")}
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            className="w-full rounded-lg border border-input bg-background py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>
        {filters.map((f) => (
          <Button
            key={f.value}
            size="small"
            variant={filter === f.value ? "contained" : "outlined"}
            aria-pressed={filter === f.value}
            sx={doctorButtonSx}
            onClick={() => onFilterChange(f.value)}
          >
            {f.label} ({f.count})
          </Button>
        ))}
        <RefreshButton loading={loading} onClick={onRefresh} />
      </div>

      <DataTable<ResultWorklistItem>
        columns={columns}
        rows={items}
        loading={loading}
        getRowId={(r) => r.id}
        onRowClick={onSelect}
        selectedRowId={selectedId}
        emptyMessage={failed ? "—" : searching ? t("doctor.results.noMatch") : t("doctor.ui.noResultsInThisView")}
        page={page}
        rowsPerPage={rowsPerPage}
        totalCount={total}
        onPageChange={onPageChange}
        onRowsPerPageChange={onRowsPerPageChange}
      />
    </Box>
  );
}
