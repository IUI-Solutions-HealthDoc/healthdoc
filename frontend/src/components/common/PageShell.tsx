"use client";

import type { ReactNode } from "react";

type PageShellProps = {
  children: ReactNode;
  className?: string;
};

/**
 * Standard flush-left page container inside MainLayout.
 * MainLayout owns the single outer padding (px-6 pt-[84px] pb-6), so pages
 * stay aligned at the exact same top-left coordinates without stacking extra
 * outer padding or max-width centering wrappers.
 */
export function PageShell({ children, className = "" }: PageShellProps) {
  return (
    <div className={`min-w-0 space-y-5 ${className}`.trim()}>
      {children}
    </div>
  );
}
