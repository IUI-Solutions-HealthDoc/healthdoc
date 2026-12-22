"use client";

import { PageShell } from "@/components/common/PageShell";
import { PermissionsWorkspace } from "@/features/admin";

export default function Page() {
  return (
    <PageShell>
      <PermissionsWorkspace />
    </PageShell>
  );
}
