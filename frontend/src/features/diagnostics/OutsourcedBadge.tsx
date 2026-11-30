"use client";

/** "Outsourced · <partner>" beside a test or study that leaves the building (0106). */
import { useLocale } from "@/lib/i18n";

export function OutsourcedBadge({ processing, partner }: { processing?: string | null; partner?: string | null }) {
  const { t } = useLocale();
  if (processing !== "outsourced") return null;
  return (
    <span className="ml-2 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-900">
      {t("diagnostics.outsourced")}
      {partner ? ` · ${partner}` : ""}
    </span>
  );
}
