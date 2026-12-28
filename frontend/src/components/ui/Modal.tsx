import * as React from "react";
import Dialog from "@mui/material/Dialog";
import DialogTitle from "@mui/material/DialogTitle";
import DialogContent from "@mui/material/DialogContent";
import DialogActions from "@mui/material/DialogActions";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import CircularProgress from "@mui/material/CircularProgress";
import { useLocale } from "@/lib/i18n";

// Inline icon so this component has zero extra dependencies
// (repo doesn't currently install @mui/icons-material).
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

function BackGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M19 12H5M12 19l-7-7 7-7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** Shows a back arrow before the title, for a dialog with more than one step. */
  onBack?: () => void;
  title: string;
  children: React.ReactNode;
  /** Buttons rendered bottom-right, e.g. [<Button key="cancel">Cancel</Button>, <Button key="save">Save</Button>] */
  actions?: React.ReactNode;
  /** "form" is 672px: two columns of fields without the width of a page. */
  size?: "xs" | "sm" | "form" | "md" | "lg" | "xl";
  /** A click outside does not close it: use where that would lose typed details. */
  keepOnOutsideClick?: boolean;
  /** Block backdrop-click / escape-key close, e.g. while a form is submitting */
  disableClose?: boolean;
  /** Shows a spinner in place of actions — use while an async save/submit is in flight */
  loading?: boolean;
}

/**
 * Shared modal for confirmations, forms, and detail views
 * (e.g. "Create Lab Order", "Add Diagnosis", "Confirm Cancel Order").
 *
 * Accessibility: MUI Dialog already handles focus trap, escape-to-close,
 * and aria-labelledby — don't re-implement these at the call site.
 */
export function Modal({
  open,
  onClose,
  onBack,
  title,
  children,
  actions,
  size = "sm",
  keepOnOutsideClick = false,
  disableClose = false,
  loading = false,
}: ModalProps) {
  const { t } = useLocale();
  const titleId = `shared-modal-title-${React.useId().replace(/:/g, "")}`;
  // The button that opened the dialog keeps focus while MUI marks the rest of
  // the page aria-hidden, and Chrome then logs "Blocked aria-hidden on an
  // element because its descendant retained focus". Release that focus first;
  // the dialog's focus trap moves it inside once it mounts. Layout effects run
  // before MUI's own open effect, which is what makes this ordering hold.
  React.useLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !active.closest("[role='dialog']")) active.blur();
  }, [open]);
  const handleClose = () => {
    if (disableClose || loading) return;
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={(_event, reason) => {
        if (reason === "backdropClick" && keepOnOutsideClick) return;
        handleClose();
      }}
      maxWidth={size === "form" ? false : size}
      fullWidth
      slotProps={size === "form" ? { paper: { sx: { maxWidth: 672 } } } : undefined}
      aria-labelledby={titleId}
    >
      <DialogTitle
        id={titleId}
        sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {onBack ? (
            <IconButton
              aria-label={t("common.back")}
              onClick={onBack}
              disabled={disableClose || loading}
              size="small"
              sx={{ width: 32, height: 32, ml: -0.5 }}
            >
              <BackGlyph />
            </IconButton>
          ) : null}
          {title}
        </span>
        <IconButton
          aria-label={t("lab.critical.closeDialog")}
          onClick={onClose}
          disabled={disableClose || loading}
          size="small"
        >
          <CloseGlyph />
        </IconButton>
      </DialogTitle>

      <DialogContent dividers>{children}</DialogContent>

      {(actions || loading) && (
        <DialogActions sx={{ px: 3, py: 2 }}>
          {loading ? (
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", pr: 1 }}>
              <CircularProgress size={18} />
            </Stack>
          ) : (
            actions
          )}
        </DialogActions>
      )}
    </Dialog>
  );
}
