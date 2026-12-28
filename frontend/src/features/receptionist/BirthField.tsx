"use client";

import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { useLocale } from "@/lib/i18n";

/** The date or age box beside the selector; the frame around both carries the border. */
export const BIRTH_INPUT =
  "h-full w-full min-w-0 flex-1 bg-transparent px-3 outline-none disabled:text-muted-foreground";

/**
 * Date of birth or age, chosen by a selector joined to the front of the box.
 *
 * Many patients at a district hospital do not know a date of birth, so every
 * screen that asks for one must accept an age as well.
 */
export function BirthField({ mode, onMode, invalid = false, disabled = false, children }: {
  mode: "dob" | "age";
  onMode: (mode: "dob" | "age") => void;
  invalid?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const { t } = useLocale();
  return (
    <div
      className={`flex h-10 w-full min-w-0 items-stretch overflow-hidden rounded-md border bg-card focus-within:ring-2 focus-within:ring-primary/20 ${
        invalid ? "border-danger" : "border-border"
      } ${disabled ? "bg-muted" : ""}`}
    >
      <div className="relative shrink-0 border-r border-border bg-muted/40">
        <select
          name="age_mode"
          aria-label={t("patient.birthMode")}
          value={mode}
          disabled={disabled}
          onChange={(event) => onMode(event.target.value as "dob" | "age")}
          className="h-full appearance-none bg-transparent pl-2.5 pr-7 text-sm font-medium outline-none disabled:text-muted-foreground"
        >
          <option value="dob">{t("patient.dobShort")}</option>
          <option value="age">{t("field.age")}</option>
        </select>
        <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
      </div>
      {children}
    </div>
  );
}
