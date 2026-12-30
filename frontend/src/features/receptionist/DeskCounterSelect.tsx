"use client";

import { useLocale } from "@/lib/i18n";
import { useDeskCounter } from "./useDeskCounter";

/** Renders nothing in a hospital that uses no counters. */
export function DeskCounterSelect({ id, bar = false, className }: { id: string; bar?: boolean; className?: string }) {
  const { t } = useLocale();
  const { counters, counter, setCounter } = useDeskCounter();
  if (counters.length === 0) return null;
  return (
    <label className={className}>
      <span className={bar ? "mb-0! hidden font-medium text-muted-foreground lg:inline" : undefined}>
        {t("counter.label")}{bar ? ":" : ""}
      </span>
      <select
        id={id}
        name="desk_counter"
        aria-label={t("nav.selectCounter")}
        value={counter ?? ""}
        onChange={(event) => setCounter(event.target.value)}
        className={bar
          ? "mt-0! h-full max-w-44 cursor-pointer bg-transparent pr-8 font-semibold text-foreground focus:outline-none"
          : "mt-1 h-10 w-full rounded-md border border-border bg-card px-2 text-sm font-medium text-foreground"}
      >
        <option value="">{t("counter.choose")}</option>
        {counters.map((name) => (
          <option key={name} value={name} className="bg-card text-foreground">{name}</option>
        ))}
      </select>
    </label>
  );
}
