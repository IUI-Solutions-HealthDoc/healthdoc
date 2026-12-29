"use client";

import { useState } from "react";
import Box from "@mui/material/Box";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import Typography from "@mui/material/Typography";

import { PageHeader } from "@/components/common/PageHeader";
import { RefreshButton } from "@/components/common/RefreshButton";
import { useLocale } from "@/lib/i18n";
import { ExportButton } from "@/components/ui/ExportButton";
import { toast } from "@/components/ui/toast";
import { meridian } from "@/styles/theme";
import {
  exportAuditLogsCsv,
  listAuditLogs,
  listDataAccessLogs,
  listFileAccessLogs,
  readAllPages,
  runAuditIntegrityCheck,
} from "../api";
import { useAuditResourceTypes } from "../hooks/useAuditResourceTypes";
import { useIntegritySummary } from "../hooks/useIntegritySummary";
import { usePagedLog } from "../hooks/usePagedLog";
import { toCsv } from "../lib/toCsv.mjs";
import type { AuditLogFilters, DataAccessFilters, FileAccessFilters } from "../types";
import { localToday } from "@/lib/dates";
import { AuditLogTable } from "./AuditLogTable";
import { DataAccessLogPanel } from "./DataAccessLogPanel";
import { FileAccessLogPanel } from "./FileAccessLogPanel";
import { IntegrityArchivePanel } from "./IntegrityArchivePanel";

type TabKey = "audit" | "data_access" | "files" | "integrity";

function LoadError({ message }: { message: string | null }) {
  return message ? (
    <Typography role="alert" sx={{ color: meridian.danger, fontSize: "0.875rem" }}>
      {message}
    </Typography>
  ) : null;
}

const FIRST_PAGE = { page: 1, page_size: 25 };
const ALL_AUDIT: AuditLogFilters = { action: "all", resource_type: "all", ...FIRST_PAGE };
const ALL_ACCESS: DataAccessFilters = { access_channel: "all", flag: "all", ...FIRST_PAGE };
const ALL_FILES: FileAccessFilters = { action: "all", ...FIRST_PAGE };

export function AuditTrailDashboard() {
  const { t } = useLocale();
  const [tab, setTab] = useState<TabKey>("audit");
  const [exporting, setExporting] = useState(false);
  const [verifying, setVerifying] = useState(false);

  const logs = usePagedLog(listAuditLogs, ALL_AUDIT, t("audit.msg.failedToLoadAuditLogs"));
  const dataAccess = usePagedLog(listDataAccessLogs, ALL_ACCESS, t("audit.msg.failedToLoadDataAccessLogs"));
  const files = usePagedLog(listFileAccessLogs, ALL_FILES, t("audit.msg.failedToLoadFileAccessLogs"));
  const integrity = useIntegritySummary();
  const resourceTypes = useAuditResourceTypes();

  const handleRunVerify = async () => {
    setVerifying(true);
    try {
      const res = await runAuditIntegrityCheck();
      if (res.any_chain_invalid) {
        toast.error(
          t("audit.integrity.verifyMismatch", {
            sealed: res.sealed_count,
            checks: res.checks_created,
          }),
        );
      } else {
        toast.success(
          t("audit.integrity.verifySuccess", {
            sealed: res.sealed_count,
            checks: res.checks_created,
          }),
        );
      }
      await Promise.all([integrity.refresh(), logs.refresh()]);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : t("audit.integrity.verifyFailed"));
    } finally {
      setVerifying(false);
    }
  };

  /**
   * Export what the reader is looking at.
   *
   * This button used to sit above the tabs and always call
   * exportAuditLogsCsv(logs.filters) — so viewing Access log and pressing
   * Export handed you AUDIT rows, filtered by the AUDIT tab's dropdowns, with
   * a toast saying it worked. The other three tabs had no export at all.
   *
   * The audit tab keeps the server endpoint on purpose: that request writes
   * its own audit_logs row ("the export itself is the compliance event", per
   * app/audit/router.py). The other tabs have no such endpoint, so their pages
   * are read one after the other. Either way the file holds every entry the
   * filters match, not only the page on screen.
   */
  const download = (csv: string, name: string) => {
    const blobUrl = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = `${name}_${localToday()}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(blobUrl);
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      if (tab === "audit") {
        const csv = await exportAuditLogsCsv(logs.filters);
        download(csv, "audit_logs");
        toast.success(t("audit.export.auditDownloaded"));
        return;
      }

      const { rows, name } =
        tab === "data_access"
          ? { rows: (await readAllPages(listDataAccessLogs, dataAccess.filters)) as Record<string, unknown>[], name: "data_access_log" }
          : tab === "files"
            ? { rows: (await readAllPages(listFileAccessLogs, files.filters)) as unknown as Record<string, unknown>[], name: "file_access_log" }
            : { rows: integrity.checks as unknown as Record<string, unknown>[], name: "integrity_checks" };

      if (rows.length === 0) {
        // Never hand over a headers-only file and call it a success. An empty
        // evidence export that reports "downloaded" is how an inspection gets
        // nothing and nobody notices.
        toast.error(t("audit.export.nothingToExport"));
        return;
      }
      download(toCsv(rows), name);
      toast.success(t("audit.export.rowsExported", { count: rows.length }));
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : t("audit.export.failed"));
    } finally {
      setExporting(false);
    }
  };

  const handleRefreshActiveTab = () => {
    if (tab === "audit") void logs.refresh();
    else if (tab === "data_access") void dataAccess.refresh();
    else if (tab === "files") void files.refresh();
    else void integrity.refresh();
  };

  const activeTabLoading =
    tab === "audit"
      ? logs.loading
      : tab === "data_access"
        ? dataAccess.loading
        : tab === "files"
          ? files.loading
          : integrity.loading;

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5 }}>
      <PageHeader
        title={t("audit.title")}
        actions={
          <>
            <RefreshButton onClick={handleRefreshActiveTab} loading={activeTabLoading} />
            <ExportButton
              formats={["csv"]}
              label={
                tab === "audit"
                  ? t("audit.export.auditCsv")
                  : tab === "data_access"
                    ? t("audit.export.accessCsv")
                    : tab === "files"
                      ? t("audit.export.fileCsv")
                      : t("audit.export.integrityCsv")
              }
              loading={exporting}
              onExport={handleExport}
            />
          </>
        }
      />

      <Box
        sx={{
          px: 2,
          py: 1.25,
          borderRadius: "12px",
          backgroundColor: "#e8eef5",
          color: meridian.brandPrimary,
          fontSize: "0.875rem",
          fontWeight: 600,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 2,
          flexWrap: "wrap",
        }}
      >
        {/* Was: "UPDATE/DELETE are blocked by trg_audit_logs_block_update —
            viewer is read-only." A database trigger name shown to an auditor.
            The fact is worth stating — an assessor specifically wants to know
            the trail cannot be edited — but it has to be stated in a way the
            reader can act on. The trigger name belongs in the schema docs. */}
        <span>
          {t("audit.readOnlyBanner")}
        </span>
      </Box>

      <Tabs
        value={tab}
        onChange={(_, v: TabKey) => setTab(v)}
        sx={{
          minHeight: 40,
          "& .MuiTab-root": { textTransform: "none", fontWeight: 600, minHeight: 40 },
        }}
      >
        <Tab value="audit" label={t("audit.tab.auditLogs")} />
        <Tab value="data_access" label={t("audit.tab.accessLog")} />
        <Tab value="files" label={t("audit.tab.fileAccess")} />
        <Tab value="integrity" label={t("audit.tab.integrity")} />
      </Tabs>

      {tab === "audit" ? (
        <>
          <LoadError message={logs.error} />
          <AuditLogTable
            rows={logs.rows}
            total={logs.total}
            loading={logs.loading}
            filters={logs.filters}
            onChange={logs.change}
            resourceTypes={resourceTypes}
          />
        </>
      ) : null}

      {tab === "data_access" ? (
        <>
          <LoadError message={dataAccess.error} />
          <DataAccessLogPanel
            rows={dataAccess.rows}
            total={dataAccess.total}
            loading={dataAccess.loading}
            filters={dataAccess.filters}
            onChange={dataAccess.change}
          />
        </>
      ) : null}

      {tab === "files" ? (
        <>
          <LoadError message={files.error} />
          <FileAccessLogPanel
            rows={files.rows}
            total={files.total}
            loading={files.loading}
            filters={files.filters}
            onChange={files.change}
          />
        </>
      ) : null}

      {tab === "integrity" ? (
        <>
        <LoadError message={integrity.error} />
        <IntegrityArchivePanel
          checks={integrity.checks}
          archives={integrity.archives}
          loading={integrity.loading}
          verifying={verifying}
          onRunVerify={() => void handleRunVerify()}
        />
        </>
      ) : null}
    </Box>
  );
}
