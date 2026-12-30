"use client";

import { useCallback, useEffect, useState } from "react";

import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { PageHeading } from "@/components/common/PageHeading";
import { listLabCorrections } from "@/features/lab/api";
import { CorrectionsPanel } from "@/features/lab/components/CorrectionsPanel";
import { LabMisPanel } from "@/features/lab/components/LabMisPanel";
import { LabWorklistPanel } from "@/features/lab/components/LabWorklistPanel";
import type { LabCorrection } from "@/features/lab/types";
import { getUserFacingError } from "@/lib/api";
import { workspaceRoles } from "@/lib/auth";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";

type LabTab = "worklist" | "corrections" | "mis";

const LAB_TABS: { id: LabTab; labelKey: MessageKey }[] = [
  { id: "worklist", labelKey: "lab.tab.worklist" },
  { id: "corrections", labelKey: "lab.tab.corrections" },
  { id: "mis", labelKey: "lab.tab.mis" },
];

function LabPageContent() {
  const { t } = useLocale();
  const { user } = useAuth();
  const canManageLab = workspaceRoles(user).includes("lab_tech");
  const [tab, setTab] = useState<LabTab>("worklist");
  const [corrections, setCorrections] = useState<LabCorrection[] | null>(null);
  const [correctionsError, setCorrectionsError] = useState<string | null>(null);
  const [loadingCorrections, setLoadingCorrections] = useState(false);

  const loadCorrections = useCallback(async () => {
    setLoadingCorrections(true);
    setCorrectionsError(null);
    try {
      setCorrections((await listLabCorrections("pending")).items);
    } catch (reason) {
      setCorrectionsError(getUserFacingError(reason, t("labCorrection.loadFailed")));
    } finally {
      setLoadingCorrections(false);
    }
  }, [t]);

  // Again on every change of tab: the worklist is where corrections are entered.
  useEffect(() => {
    void loadCorrections();
  }, [loadCorrections, tab]);

  // A doctor sees the tab only when a correction is theirs to sign.
  const showCorrections = canManageLab || Boolean(corrections?.some((row) => row.can_approve)) || tab === "corrections";

  return (
    <div className="space-y-6 p-6">
      <PageHeading
        titleKey="lab.title"
        subtitleKey={canManageLab ? "lab.subtitle" : "lab.subtitleReadOnly"}
      />

      <div className="flex gap-1 border-b border-border">
        {LAB_TABS.filter((entry) => entry.id !== "corrections" || showCorrections).map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setTab(entry.id)}
            className={`px-4 py-2 text-sm ${
              tab === entry.id
                ? "border-b-2 border-primary font-medium text-primary"
                : "text-muted-foreground"
            }`}
          >
            {t(entry.labelKey)}
            {entry.id === "corrections" && corrections?.length ? ` (${corrections.length})` : ""}
          </button>
        ))}
      </div>

      {tab === "worklist" ? <LabWorklistPanel /> : null}
      {tab === "corrections" ? (
        <CorrectionsPanel
          corrections={corrections}
          error={correctionsError}
          loading={loadingCorrections}
          onReload={() => void loadCorrections()}
        />
      ) : null}
      {tab === "mis" ? <LabMisPanel /> : null}
    </div>
  );
}

export default function LabPage() {
  return (
    <ModuleCapabilityGate module="lab">
      <LabPageContent />
    </ModuleCapabilityGate>
  );
}
