"use client";

import type { ReactNode } from "react";
import Link from "next/link";

import { PageHeader } from "@/components/common/PageHeader";
import { useLocale } from "@/lib/i18n";

type Props = {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  backHref?: string;
};

export function AdminPageHeader({ title, subtitle, actions, backHref }: Props) {
  const { t } = useLocale();
  return (
    <div className="space-y-1.5">
      {backHref ? (
        <Link
          href={backHref}
          className="inline-block text-xs font-semibold text-primary underline underline-offset-2 hover:opacity-80"
        >
          {t("admin.ui.backToAdministration")}
        </Link>
      ) : null}
      <PageHeader title={title} subtitle={subtitle} actions={actions} />
    </div>
  );
}
