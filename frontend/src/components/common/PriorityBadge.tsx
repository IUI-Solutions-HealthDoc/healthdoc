"use client";

import { Badge } from "@/components/ui/Badge";
import { useLocale } from "@/lib/i18n";

/** Marks an order as urgent or STAT; routine orders carry no mark. */
export function PriorityBadge({ priority }: { priority?: string | null }) {
  const { t } = useLocale();
  if (priority !== "stat" && priority !== "urgent") return null;
  return (
    <Badge variant={priority === "stat" ? "destructive" : "outline"}>
      {t(`doctor.orderPriority.${priority}`)}
    </Badge>
  );
}
