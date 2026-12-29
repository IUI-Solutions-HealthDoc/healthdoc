"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * The backdrop for a hand-built window: it lies over the whole screen, closes
 * on Escape and is announced as a dialog.
 *
 * It is drawn at the end of the page, not where it is opened. A window opened
 * from the header sat inside the header, whose blurred background makes it the
 * box that "fixed" is measured from, so the top of the critical alerts window
 * was cut off (bug sheet, 28 Dec 2026).
 */
export function Overlay({ onClose, label, labelledBy, className = "", children }: {
  onClose: () => void;
  label?: string;
  labelledBy?: string;
  className?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });

  useEffect(() => {
    const before = document.activeElement;
    // A field with autofocus has already taken it.
    if (!box.current?.contains(before)) box.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Only the window on top closes.
      const open = document.querySelectorAll('[role="dialog"]');
      if (open.length && open[open.length - 1] !== box.current && !box.current?.contains(open[open.length - 1])) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      aria-labelledby={labelledBy}
      tabIndex={-1}
      className={`fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/60 p-4 outline-none ${className}`.trim()}
    >
      {children}
    </div>,
    document.body,
  );
}
