"use client";

import { useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { HfrFacilityRegistry } from "@/features/admin/HfrFacilityRegistry";
import { HfrRegistration } from "@/features/admin/HfrRegistration";
import { HpidCreation } from "@/features/admin/HpidCreation";
import { HprProfessionalRegistration } from "@/features/admin/HprProfessionalRegistration";
import { HprLoginPanel } from "@/features/admin/HprLoginPanel";
import { useLocale } from "@/lib/i18n";

export default function Page() {
  const { t } = useLocale();
  const [signedIn, setSignedIn] = useState(false);
  // A new HPID signs its professional in; the login panel reloads to show it.
  const [hprReload, setHprReload] = useState(0);
  return (
    <PageShell>
      <PageHeader title={t("admin.hfr.title")} />
      <HfrFacilityRegistry />
      <HprLoginPanel reloadKey={hprReload} onChange={(session) => setSignedIn(session.logged_in)} />
      <HpidCreation onSignedIn={() => setHprReload((n) => n + 1)} />
      {/* Remounted too: an Aadhaar check can give an open login its KYC, which the form reads on mount. */}
      <HprProfessionalRegistration key={hprReload} signedIn={signedIn} />
      <HfrRegistration signedIn={signedIn} />
    </PageShell>
  );
}
