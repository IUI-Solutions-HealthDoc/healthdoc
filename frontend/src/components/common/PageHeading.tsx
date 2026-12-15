"use client";

import { useEffect } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";

type Props = {
  titleKey: MessageKey;
  subtitleKey?: MessageKey;
  className?: string;
  titleClassName?: string;
};

/** Localized page title/subtitle for role dashboards. */
export function PageHeading({
  titleKey,
  subtitleKey,
  className = "space-y-1",
  titleClassName = "text-2xl font-semibold",
}: Props) {
  const { t } = useLocale();
  const title = t(titleKey);
  // Next's route announcer reads document.title, which was "HealthDoc HIMS"
  // on every screen, so a screen reader heard that instead of the page
  // (QA, /receptionist/patient-search, 15 Dec 2026). Browser tabs and
  // history entries become distinguishable as a side benefit.
  useEffect(() => {
    const previous = document.title;
    document.title = `${title} · HealthDoc HIMS`;
    return () => {
      document.title = previous;
    };
  }, [title]);
  return (
    <div className={className}>
      <h1 className={titleClassName}>{title}</h1>
      {subtitleKey ? (
        <p className="text-sm text-muted-foreground">{t(subtitleKey)}</p>
      ) : null}
    </div>
  );
}
