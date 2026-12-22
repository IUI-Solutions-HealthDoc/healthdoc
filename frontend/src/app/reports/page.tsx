"use client";

import { useState } from "react";
import Stack from "@mui/material/Stack";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { BillingMisPanel, EdCensusPanel, MisDashboard, ReceptionistTrackerPanel } from "@/features/reports";
import { ROLES } from "@/config/roles";
import { useLocale } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";

/**
 * Reports and Executive Operational MIS:
 * - Receptionist live tracker & queue wait time
 * - Emergency Department live census & triage acuity
 * - Clinical & facility KPI snapshots
 * - Billing & collection MIS
 */
const CLINICAL_KPI_ROLES: string[] = [ROLES.ADMIN, ROLES.AUDITOR, ROLES.SUPERVISOR, ROLES.DOCTOR, ROLES.NURSE];
const FINANCE_MIS_ROLES: string[] = [ROLES.ADMIN, ROLES.AUDITOR, ROLES.BILLING];

export default function Page() {
  const { user } = useAuth();
  const { t } = useLocale();
  const [refreshTick, setRefreshTick] = useState(0);
  const role = user?.role ?? "";

  return (
    <PageShell>
      <PageHeader
        title={t("reports.title")}
        actions={<RefreshButton onClick={() => setRefreshTick((n) => n + 1)} />}
      />
      <Stack key={refreshTick} spacing={3}>
        <ReceptionistTrackerPanel />
        <EdCensusPanel />
        {CLINICAL_KPI_ROLES.includes(role) ? <MisDashboard /> : null}
        {FINANCE_MIS_ROLES.includes(role) ? <BillingMisPanel /> : null}
      </Stack>
    </PageShell>
  );
}
