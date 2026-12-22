"use client";

import { PageShell } from "@/components/common/PageShell";
import { UsersWorkspace } from "@/features/admin";

export default function Page() {
  return (
    <PageShell>
      <UsersWorkspace />
    </PageShell>
  );
}
