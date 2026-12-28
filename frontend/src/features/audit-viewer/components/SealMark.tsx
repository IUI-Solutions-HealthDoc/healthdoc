"use client";

import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import ScheduleOutlinedIcon from "@mui/icons-material/ScheduleOutlined";

import { useLocale } from "@/lib/i18n";

/** Entries are sealed in the background, so a new one is unsealed for a few minutes. */
export function SealMark({ sealed }: { sealed: boolean }) {
  const { t } = useLocale();
  const Icon = sealed ? LockOutlinedIcon : ScheduleOutlinedIcon;
  return (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium ${
        sealed ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"
      }`}
    >
      <Icon sx={{ fontSize: 13 }} aria-hidden />
      {sealed ? t("audit.seal.sealed") : t("audit.seal.sealing")}
    </span>
  );
}
