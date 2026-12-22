"use client";

import { PageShell } from "@/components/common/PageShell";
import { AccountRequestsWorkspace } from "@/features/admin";

export default function Page() {
  return (
    <PageShell>
      <AccountRequestsWorkspace />
    </PageShell>
  );
}
