"use client";

import { useLocale, type MessageKey } from "@/lib/i18n";
import { usePageTitle } from "@/lib/use-page-title";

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
  usePageTitle(title);
  return (
    <div className={className}>
      <h1 className={titleClassName}>{title}</h1>
      {subtitleKey ? (
        <p className="text-sm text-muted-foreground">{t(subtitleKey)}</p>
      ) : null}
    </div>
  );
}
