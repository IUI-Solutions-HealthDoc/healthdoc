"use client";

/**
 * Finding one medicine in a list of short stock. The list keeps to a box of
 * fixed height, so two hundred short medicines do not push the rest of the
 * page out of reach (QA 26 Dec 2026).
 */
import { useMemo, useState } from "react";

import { useLocale } from "@/lib/i18n";

export type ShortFilter = "all" | "low" | "out";

export function useShortStock<T>(items: T[], read: (item: T) => { name: string; out: boolean }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ShortFilter>("all");
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => {
      const { name, out } = read(item);
      return (filter === "all" || (filter === "out") === out) && (!needle || name.toLowerCase().includes(needle));
    });
  }, [items, query, filter, read]);
  return { query, setQuery, filter, setFilter, shown };
}

export function ShortStockControls({
  id,
  query,
  setQuery,
  filter,
  setFilter,
  shown,
  total,
}: {
  id: string;
  query: string;
  setQuery: (value: string) => void;
  filter: ShortFilter;
  setFilter: (value: ShortFilter) => void;
  shown: number;
  total: number;
}) {
  const { t } = useLocale();
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <input
        id={`${id}-search`}
        name="medicine_search"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t("monitor.ph.searchShort")}
        aria-label={t("monitor.ph.searchShort")}
        className="h-9 min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 sm:max-w-60"
      />
      <select
        id={`${id}-filter`}
        name="stock_filter"
        value={filter}
        onChange={(event) => setFilter(event.target.value as ShortFilter)}
        aria-label={t("monitor.ph.filterLabel")}
        className="h-9 rounded-md border border-border bg-card pl-2.5 pr-9"
      >
        <option value="all">{t("monitor.ph.filterAll")}</option>
        <option value="low">{t("monitor.ph.statusLow")}</option>
        <option value="out">{t("monitor.ph.statusOut")}</option>
      </select>
      <span className="text-xs tabular-nums text-muted-foreground">{t("monitor.ph.showing", { shown, total })}</span>
    </div>
  );
}
