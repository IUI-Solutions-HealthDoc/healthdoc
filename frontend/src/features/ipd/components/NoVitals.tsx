"use client";

import Link from "next/link";

import { useAuth } from "@/providers/auth-provider";
import { workspaceRoles } from "@/lib/auth";
import { canRoleAccessPath } from "@/lib/auth/routes";
import { useLocale } from "@/lib/i18n";

/**
 * Vitals are entered on the nursing ward dashboard, not on this chart. The
 * chart sent people to the checklist and the checklist sent them back to the
 * chart (QA 25 Dec 2026).
 */
export function NoVitals({ admissionId }: { admissionId: string }) {
  const { t } = useLocale();
  const { user } = useAuth();
  const canRecord = workspaceRoles(user).some((role) => canRoleAccessPath(role, "/nurse/ward-dashboard"));
  return (
    <p className="text-sm text-muted-foreground">
      {t("ipd.noVitals")}{" "}
      {canRecord ? (
        <Link
          href={`/nurse/ward-dashboard?admission=${admissionId}`}
          className="font-semibold text-primary underline"
        >
          {t("ipd.recordVitals")}
        </Link>
      ) : (
        t("ipd.nurseRecordsVitals")
      )}
    </p>
  );
}
