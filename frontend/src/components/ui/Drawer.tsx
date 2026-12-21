"use client";

import * as React from "react";
import MuiDrawer from "@mui/material/Drawer";
import IconButton from "@mui/material/IconButton";
import CircularProgress from "@mui/material/CircularProgress";

import { useLocale } from "@/lib/i18n";

function CloseGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M18 6L6 18M6 6l12 12"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  disableClose?: boolean;
  loading?: boolean;
  /** Desktop panel width in px (full-width on mobile). Defaults to 540. */
  width?: number;
}

/**
 * Shared right-hand slide-over drawer for detail editing and onboarding forms.
 * Uses MUI Drawer for focus trap, backdrop dismiss, and escape-to-close.
 */
export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  actions,
  disableClose = false,
  loading = false,
  width = 540,
}: DrawerProps) {
  const { t } = useLocale();
  const titleId = `shared-drawer-title-${React.useId().replace(/:/g, "")}`;

  // Release opener button focus before MUI marks the background aria-hidden.
  React.useLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !active.closest("[role='presentation']")) {
      active.blur();
    }
  }, [open]);

  const handleClose = () => {
    if (disableClose || loading) return;
    onClose();
  };

  return (
    <MuiDrawer
      anchor="right"
      open={open}
      onClose={handleClose}
      aria-labelledby={titleId}
      slotProps={{
        paper: {
          role: "dialog",
          "aria-modal": true,
          "aria-labelledby": titleId,
          sx: {
            width: { xs: "100%", sm: `${width}px` },
            maxWidth: "100vw",
            display: "flex",
            flexDirection: "column",
            backgroundColor: "var(--card, #ffffff)",
            color: "var(--foreground, #0f172a)",
          },
        },
      }}
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h2 id={titleId} className="text-base font-semibold text-foreground">
            {title}
          </h2>
          {subtitle ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>
          ) : null}
        </div>
        <IconButton
          aria-label={t("lab.critical.closeDialog")}
          onClick={handleClose}
          disabled={disableClose || loading}
          size="small"
        >
          <CloseGlyph />
        </IconButton>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

      {(actions || loading) && (
        <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/20 px-5 py-3">
          {loading ? <CircularProgress size={18} /> : actions}
        </div>
      )}
    </MuiDrawer>
  );
}
