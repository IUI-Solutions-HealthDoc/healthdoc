"use client";

import { useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import { Drawer } from "@/components/ui/Drawer";
import { useResults } from "../hooks/useResults";
import { ResultDetailPanel } from "./ResultDetailPanel";
import { ResultsWorklistPanel } from "./ResultsWorklistPanel";
import { ExternalReferralInbox } from "./ExternalReferralInbox";
import { useLocale } from "@/lib/i18n";

export function ResultsWorkspace() {
  const [source, setSource] = useState("local");
  const { t } = useLocale();
  return <Box>
    <Tabs value={source} onChange={(_event, value: string) => setSource(value)} aria-label={t("doctor.ui.resultsSource")} sx={{ mb: 2 }}>
      <Tab id="local-results-tab" aria-controls="local-results-panel" value="local" label={t("doctor.resultsTabLocal")} />
      <Tab id="external-results-tab" aria-controls="external-results-panel" value="external" label={t("doctor.resultsTabExternal")} />
    </Tabs>
    <Box role="tabpanel" id={`${source}-results-panel`} aria-labelledby={`${source}-results-tab`}>
      {source === "local" ? <LocalResultsWorkspace /> : <ExternalReferralInbox />}
    </Box>
  </Box>;
}

/**
 * Result viewers and doctor sign-off. The opened result slides in beside the
 * worklist: below it, it was out of sight after 200 rows (QA 25 Dec 2026).
 */
function LocalResultsWorkspace() {
  const { t } = useLocale();
  const {
    items,
    counts,
    total,
    loading,
    error,
    refresh,
    filter,
    setFilter,
    searchText,
    setSearchText,
    searching,
    page,
    setPage,
    rowsPerPage,
    setRowsPerPage,
    selected,
    select,
    close,
    detailLoading,
    labResult,
    radReport,
    labVersions,
    radVersions,
    pendingCorrection,
    viewingVersion,
    setViewingVersion,
    viewingIsCurrent,
    review,
    signing,
    advance,
  } = useResults();

  const versions = (selected?.order_type === "lab" ? labVersions : radVersions).map((v) => ({
    version: v.version,
    is_current: v.is_current,
    status: v.status,
    created_at: v.created_at,
  }));

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5 }}>
      {error ? (
        <Alert severity="error" sx={{ borderRadius: "12px" }}>
          {error}
        </Alert>
      ) : null}

      <ResultsWorklistPanel
        items={items}
        loading={loading}
        failed={error !== null}
        onRefresh={() => void refresh()}
        filter={filter}
        counts={counts}
        search={searchText}
        onSearchChange={setSearchText}
        searching={searching}
        page={page}
        rowsPerPage={rowsPerPage}
        total={total}
        onPageChange={setPage}
        onRowsPerPageChange={setRowsPerPage}
        selectedId={selected?.id ?? null}
        onFilterChange={setFilter}
        onSelect={select}
      />

      {selected ? (
        <Drawer
          open
          onClose={close}
          width={760}
          title={selected.test_name}
          subtitle={t("doctor.ui.patientNameUhidUhidAccessionNumber", {
            patient_name: selected.patient_name,
            uhid: selected.uhid,
            accession_number: selected.accession_number,
          })}
        >
          <ResultDetailPanel
            key={selected.id}
            item={selected}
            loading={detailLoading}
            labResult={labResult}
            radReport={radReport}
            versions={versions}
            pendingCorrection={pendingCorrection}
            viewingVersion={viewingVersion}
            onVersionChange={setViewingVersion}
            viewingIsCurrent={viewingIsCurrent}
            review={review}
            signing={signing}
            onSign={(notes?: string) => advance("signed_off", notes)}
            onMarkReviewed={() => advance("reviewed")}
          />
        </Drawer>
      ) : null}
    </Box>
  );
}
