"use client";

import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";

import { localToday } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { LogFilters } from "../types";

type Range = Pick<LogFilters, "from" | "to">;

function daysBefore(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function shortcuts(): { label: MessageKey; from: string; to: string }[] {
  const today = localToday();
  const yesterday = daysBefore(today, 1);
  return [
    { label: "audit.range.today", from: today, to: today },
    { label: "audit.range.yesterday", from: yesterday, to: yesterday },
    { label: "audit.range.last7", from: daysBefore(today, 6), to: today },
    { label: "audit.range.thisMonth", from: `${today.slice(0, 8)}01`, to: today },
  ];
}

export function LogDateFields({ from, to, onChange }: Range & { onChange: (range: Range) => void }) {
  const { t } = useLocale();
  const invalid = Boolean(from && to && from > to);
  return (
    <>
      <TextField
        size="small"
        type="date"
        label={t("audit.list.from")}
        value={from ?? ""}
        onChange={(e) => onChange({ from: e.target.value || undefined, to })}
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { max: to } }}
        sx={{ width: 160 }}
      />
      <TextField
        size="small"
        type="date"
        label={t("audit.list.to")}
        value={to ?? ""}
        onChange={(e) => onChange({ from, to: e.target.value || undefined })}
        error={invalid}
        helperText={invalid ? t("reports.kpi.customRangeInvalid") : undefined}
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: from } }}
        sx={{ width: 160 }}
      />
    </>
  );
}

/** Today, Yesterday, Last 7 days, This month. Pressing the chosen one again clears it. */
export function LogDateShortcuts({ from, to, onChange }: Range & { onChange: (range: Range) => void }) {
  const { t } = useLocale();
  return (
    <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: "wrap" }}>
      {shortcuts().map((range) => {
        const chosen = range.from === from && range.to === to;
        return (
          <Button
            key={range.label}
            size="small"
            variant={chosen ? "contained" : "outlined"}
            aria-pressed={chosen}
            onClick={() => onChange(chosen ? { from: undefined, to: undefined } : { from: range.from, to: range.to })}
            sx={{ textTransform: "none", borderRadius: "999px", px: 1.75, py: 0.25 }}
          >
            {t(range.label)}
          </Button>
        );
      })}
    </Stack>
  );
}
