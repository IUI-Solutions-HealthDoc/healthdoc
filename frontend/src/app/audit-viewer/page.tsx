"use client";

import { PageShell } from "@/components/common/PageShell";
import { AuditTrailDashboard } from "@/features/audit-viewer";

/** Auditor workplace — not nested under Admin. */
export default function Page() {
  return (
    <PageShell>
      <AuditTrailDashboard />
    </PageShell>
  );
}
