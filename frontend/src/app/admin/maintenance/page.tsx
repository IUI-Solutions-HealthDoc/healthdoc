"use client";

import { useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { MaintenanceLogPanel } from "@/features/maintenance/MaintenanceLogPanel";
import { useLocale } from "@/lib/i18n";

export default function Page() {
  const { t } = useLocale();
  const [refreshTick, setRefreshTick] = useState(0);
  return (
    <PageShell>
      <PageHeader
        title={t("maintenance.title")}
        actions={<RefreshButton onClick={() => setRefreshTick((n) => n + 1)} />}
      />
      <MaintenanceLogPanel refreshSignal={refreshTick} />
    </PageShell>
  );
}
