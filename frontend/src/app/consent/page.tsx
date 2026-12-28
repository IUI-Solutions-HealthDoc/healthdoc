"use client";

import { PageShell } from "@/components/common/PageShell";
import { ConsentDashboard } from "@/features/consent";

export default function Page() {
  return (
    <PageShell>
      <ConsentDashboard />
    </PageShell>
  );
}
