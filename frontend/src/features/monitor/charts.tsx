"use client";

/**
 * Shared pieces for the control-room tabs: stat tiles, chart panels, colours
 * and number formats.
 *
 * Tiles size their text to the box, not the other way round: a value such as
 * "₹55,16,695" or "59/113" used to run past a fixed-width tile on a laptop
 * (QA 30 Nov 2026), so long values shrink and wrap and money is shown in lakh
 * or crore with the exact figure in the tooltip.
 */
import type { ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

// Colour-blind-safe set (Okabe–Ito), so series stay apart for every reader.
export const C = {
  blue: "#0072B2",
  orange: "#E69F00",
  green: "#009E73",
  red: "#D55E00",
  purple: "#CC79A7",
  sky: "#56B4E9",
  yellow: "#F0E442",
  grey: "#6B7280",
};

export const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
export const whole = new Intl.NumberFormat("en-IN");

/** ₹55.2 L, ₹1.3 Cr (localized in Hindi): short enough for a tile; exact amount goes in its title. */
export function compactRupees(
  value: number,
  units: { lakh: string; crore: string } = { lakh: "L", crore: "Cr" },
): string {
  if (value >= 1e7) return `₹${(value / 1e7).toFixed(value >= 1e8 ? 0 : 2)} ${units.crore}`;
  if (value >= 1e5) return `₹${(value / 1e5).toFixed(value >= 1e6 ? 1 : 2)} ${units.lakh}`;
  return rupees.format(value);
}

export function shortDay(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

/** A trailing 7-day mean, so weekday swings do not hide the direction of travel. */
export function rolling(values: (number | null)[], size = 7): (number | null)[] {
  return values.map((_, i) => {
    if (i < size - 1) return null;
    const slice = values.slice(i - size + 1, i + 1).filter((v): v is number => v !== null);
    if (!slice.length) return null;
    return Math.round((slice.reduce((a, b) => a + b, 0) / slice.length) * 10) / 10;
  });
}

/** An auto-fitting grid: as many tiles per row as fit at a readable width.
 * Pass columns={6} on 6-card strips so tablet (~1002px) lays out 3x2 instead of 5+1 orphan. */
export function StatGrid({ children, columns }: { children: ReactNode; columns?: 6 }) {
  const cls =
    columns === 6
      ? "grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6"
      : "grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-3";
  return <div className={cls}>{children}</div>;
}

export function Stat({
  label,
  value,
  hint,
  tone,
  title,
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: string;
  title?: string;
}) {
  const text = String(value);
  // Shrink long values instead of letting them spill out of the tile.
  const size = text.length > 9 ? "text-lg" : text.length > 6 ? "text-xl" : "text-2xl";
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card p-3" title={title}>
      <p className="text-xs leading-snug text-muted-foreground">{label}</p>
      <p className={`mt-1 break-words font-semibold leading-tight tabular-nums ${size} ${tone ?? ""}`}>{text}</p>
      {hint ? <p className="mt-0.5 break-words text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function Panel({
  title,
  note,
  footnote,
  children,
  wide,
  tall,
  height,
}: {
  title: string;
  note?: string;
  /** Shown under the chart it explains. */
  footnote?: string;
  children: ReactNode;
  wide?: boolean;
  tall?: boolean;
  /** For a chart whose length depends on its rows, in px. */
  height?: number;
}) {
  return (
    <section className={`min-w-0 rounded-lg border border-border p-3 ${wide ? "lg:col-span-2" : ""}`}>
      <h3 className="text-sm font-semibold">{title}</h3>
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      <div className={`mt-2 w-full ${tall ? "h-80" : "h-64"}`} style={height ? { height } : undefined}>
        {children}
      </div>
      {footnote ? <p className="mt-1 text-xs text-muted-foreground">{footnote}</p> : null}
    </section>
  );
}

export function Loading({ error, loading }: { error: string | null; loading: string }) {
  return error ? (
    <p className="text-sm text-danger" role="alert">
      {error}
    </p>
  ) : (
    <p className="text-sm text-muted-foreground">{loading}</p>
  );
}

/** The 30/90/180-day buttons, shown beside what they change. */
export function WindowPicker({
  windows,
  days,
  onChange,
  label,
}: {
  windows: readonly number[];
  days: number;
  onChange: (days: number) => void;
  label?: string;
}) {
  const { t } = useLocale();
  return (
    <div className="flex items-center gap-1" role="group" aria-label={t("monitor.an.windowLabel")}>
      {label ? <span className="mr-1 text-sm text-muted-foreground">{label}</span> : null}
      {windows.map((n) => (
        <button
          key={n}
          type="button"
          onClick={() => onChange(n)}
          aria-pressed={days === n}
          className={`h-9 rounded-md border px-3 text-sm font-medium transition-colors ${days === n ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:bg-muted/50"}`}
        >
          {t("monitor.an.days", { n })}
        </button>
      ))}
    </div>
  );
}
