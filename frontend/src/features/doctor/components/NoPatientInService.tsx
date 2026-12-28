"use client";

import Box from "@mui/material/Box";
import Link from "next/link";

import { PageHeading } from "@/components/common/PageHeading";
import { useLocale, type MessageKey } from "@/lib/i18n";

import { doctorPageSx } from "../panelSx";

/** Orders and prescriptions belong to a consultation, which starts by calling a patient from the queue. */
export function NoPatientInService({ titleKey }: { titleKey: MessageKey }) {
  const { t } = useLocale();
  return (
    <Box sx={doctorPageSx}>
      <PageHeading titleKey={titleKey} className="mb-4 space-y-1" />
      <div className="surface-card space-y-4 p-6 text-sm">
        <p>{t("common.noPatientInService")}</p>
        <Link
          href="/doctor/dashboard"
          className="inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
        >
          {t("doctor.goToQueue")}
        </Link>
      </div>
    </Box>
  );
}
