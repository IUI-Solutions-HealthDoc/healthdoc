"use client";

import { RefreshCw } from "lucide-react";

import { useLocale } from "@/lib/i18n";

type RefreshButtonProps = {
  onClick: () => void;
  loading?: boolean;
  disabled?: boolean;
  label?: string;
  className?: string;
};

/**
 * Compact 36x36 bordered icon-only refresh control for live, multi-user, or
 * asynchronously updated screens.
 */
export function RefreshButton({
  onClick,
  loading = false,
  disabled = false,
  label,
  className = "",
}: RefreshButtonProps) {
  const { t } = useLocale();
  const text = label ?? t("common.refresh");
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      aria-label={text}
      title={text}
      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 ${className}`.trim()}
    >
      <RefreshCw
        className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
        aria-hidden="true"
      />
    </button>
  );
}
