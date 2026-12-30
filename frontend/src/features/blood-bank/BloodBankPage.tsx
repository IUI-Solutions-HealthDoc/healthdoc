"use client";

import { toast } from "@/components/ui/toast";
import { useCallback, useEffect, useRef, useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Heart,
  Package,
  RefreshCw,
  Send,
  ShieldAlert,
  TestTube,
  X,
} from "lucide-react";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import {
  fetchBloodCrossmatches,
  fetchBloodDonors,
  fetchBloodUnits,
  issueBloodUnit,
  recordTransfusionReaction,
} from "./api";
import { BloodCrossmatchModal } from "./components/BloodCrossmatchModal";
import { BloodDonorRegistry } from "./components/BloodDonorRegistry";
import { BloodInventoryGrid } from "./components/BloodInventoryGrid";
import { formatDateTime } from "@/lib/api";
import { workspaceRoles } from "@/lib/auth";
import { useLocale, translate } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import {
  formatBloodGroup,
  formatComponentType,
  type BloodCrossmatch,
  type BloodDonor,
  type BloodUnit,
} from "./types";

export function BloodBankPage() {
  const { t } = useLocale();
  const { user } = useAuth();
  const roles = workspaceRoles(user);
  const canIssueOrLogReaction = roles.some((r) =>
    r === "lab_tech" || r === "nurse" || r === "doctor" || r === "admin"
  );

  const [activeTab, setActiveTab] = useState<"inventory" | "donors" | "crossmatches">("inventory");
  const [units, setUnits] = useState<BloodUnit[]>([]);
  const [donors, setDonors] = useState<BloodDonor[]>([]);
  const [crossmatches, setCrossmatches] = useState<BloodCrossmatch[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSequence = useRef(0);

  const [selectedUnitForXm, setSelectedUnitForXm] = useState<BloodUnit | null>(null);

  // Issue reserved crossmatch modal
  const [issueTarget, setIssueTarget] = useState<BloodCrossmatch | null>(null);
  const [issueDestination, setIssueDestination] = useState("");
  const [issueNotes, setIssueNotes] = useState("");
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);

  // Adverse reaction modal
  const [reactionTarget, setReactionTarget] = useState<BloodCrossmatch | null>(null);
  const [reactionSeverity, setReactionSeverity] = useState<"mild" | "moderate" | "severe" | "life_threatening">("mild");
  const [reactionText, setReactionText] = useState("");
  const [reactionBusy, setReactionBusy] = useState(false);
  const [reactionError, setReactionError] = useState<string | null>(null);

  // A refused or failed inventory read is not an empty blood bank. The tab
  // counts and grids only describe data that actually arrived, and a refresh
  // after a save no longer replaces the page with a spinner.
  const loadData = useCallback(async () => {
    const request = ++loadSequence.current;
    setLoadError(null);
    try {
      const [u, d, xm] = await Promise.all([
        fetchBloodUnits(),
        fetchBloodDonors(),
        fetchBloodCrossmatches(),
      ]);
      if (request !== loadSequence.current) return;
      setUnits(u);
      setDonors(d);
      setCrossmatches(xm);
      setLoaded(true);
    } catch (err: unknown) {
      if (request === loadSequence.current)
        setLoadError(err instanceof Error && err.message ? err.message : translate("bloodBank.errLoad"));
    } finally {
      if (request === loadSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleConfirmIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issueTarget || issueBusy) return;
    setIssueBusy(true);
    setIssueError(null);
    try {
      const combinedNotes = [
        issueDestination.trim() && `Destination: ${issueDestination.trim()}`,
        issueNotes.trim(),
      ]
        .filter(Boolean)
        .join("\n");
      await issueBloodUnit(
        {
          crossmatch_id: issueTarget.id,
          notes: combinedNotes || null,
        },
        crypto.randomUUID(),
      );
      setIssueTarget(null);
      toast.success(t("bloodBank.msg.unitIssued"));
      setIssueDestination("");
      setIssueNotes("");
      await loadData();
    } catch (err: unknown) {
      setIssueError(err instanceof Error ? err.message : t("bloodBank.msg.issueFailed"));
    } finally {
      setIssueBusy(false);
    }
  };

  const handleRecordReaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reactionTarget || !reactionText.trim() || reactionBusy) return;
    setReactionBusy(true);
    setReactionError(null);
    try {
      await recordTransfusionReaction(
        reactionTarget.id,
        {
          adverse_reactions: reactionText.trim(),
          severity: reactionSeverity,
        },
        crypto.randomUUID(),
      );
      setReactionTarget(null);
      toast.success(t("bloodBank.msg.reactionSaved"));
      setReactionText("");
      setReactionSeverity("mild");
      await loadData();
    } catch (err: unknown) {
      setReactionError(err instanceof Error ? err.message : t("bloodBank.msg.reactionFailed"));
    } finally {
      setReactionBusy(false);
    }
  };

  const pendingIssueCount = crossmatches.filter(
    (xm) => !xm.issued_at && xm.compatibility_result === "compatible",
  ).length;

  return (
    <PageShell>
      <PageHeader
        title={t("bloodBank.title")}
        subtitle={t("bloodBank.subtitle")}
        actions={
          <>
            <div className="inline-flex flex-wrap items-center rounded-md bg-muted p-0.5 border border-border">
              <button
                type="button"
                onClick={() => setActiveTab("inventory")}
                className={`flex h-8 items-center gap-1.5 rounded px-3 text-xs font-semibold transition-all ${
                  activeTab === "inventory"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Package className="h-3.5 w-3.5 text-rose-500" />
                {t("bloodBank.tab.inventory", { count: loaded ? units.length : "—" })}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("donors")}
                className={`flex h-8 items-center gap-1.5 rounded px-3 text-xs font-semibold transition-all ${
                  activeTab === "donors"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Heart className="h-3.5 w-3.5 text-rose-500" />
                {t("bloodBank.tab.donors", { count: loaded ? donors.length : "—" })}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("crossmatches")}
                className={`flex h-8 items-center gap-1.5 rounded px-3 text-xs font-semibold transition-all ${
                  activeTab === "crossmatches"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <TestTube className="h-3.5 w-3.5 text-rose-500" />
                <span>
                  Crossmatches & Issue ({loaded ? crossmatches.length : "—"})
                </span>
                {pendingIssueCount > 0 && (
                  <span className="ml-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                    {pendingIssueCount} reserved
                  </span>
                )}
              </button>
            </div>
            <RefreshButton onClick={() => void loadData()} loading={loading} />
          </>
        }
      />

      {loading ? (
        <div className="flex items-center justify-center p-16 text-muted-foreground">
          <RefreshCw className="h-6 w-6 animate-spin mr-2" />
          <span>{t("bloodBank.loading")}</span>
        </div>
      ) : loadError && !loaded ? (
        <div role="alert" className="rounded-2xl border border-destructive/30 bg-destructive/10 p-8 text-center text-sm text-destructive space-y-3">
          <AlertCircle className="h-8 w-8 mx-auto" />
          <p>{t("bloodBank.ui.bloodBankDataCouldNotBe", { loadError })}</p>
          <p className="text-xs text-muted-foreground">{t("bloodBank.errLoadNotEmpty")}</p>
          <button
            type="button"
            onClick={() => void loadData()}
            className="rounded-xl border border-destructive/40 px-4 py-2 text-xs font-semibold hover:bg-destructive/10 transition-colors"
          >{t("bloodBank.retryLoad")}</button>
        </div>
      ) : (
        <>
          {loadError && (
            <p role="alert" className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />{t("bloodBank.ui.theLatestRefreshFailed")}{" "}{loadError}{t("bloodBank.ui.unitsAndDonorsShownMayBe")}</p>
          )}
          {activeTab === "inventory" ? (
            <BloodInventoryGrid
              units={units}
              donors={donors}
              onRefresh={loadData}
              onOpenCrossmatch={(u) => setSelectedUnitForXm(u)}
              onGoToDonors={() => setActiveTab("donors")}
            />
          ) : activeTab === "donors" ? (
            <BloodDonorRegistry donors={donors} onRefresh={loadData} />
          ) : (
            <div className="rounded-2xl border border-border bg-card overflow-hidden shadow-sm">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-muted/30">
                <div>
                  <h2 className="text-sm font-bold text-foreground">
                    Crossmatch Queue, Issue Log & Haemovigilance
                  </h2>
                  <p className="text-[11px] text-muted-foreground">
                    Issue reserved compatible units and record any post-transfusion adverse reactions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadData()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/50 text-muted-foreground font-semibold">
                    <tr>
                      <th className="p-3">Bag / Component</th>
                      <th className="p-3">Group</th>
                      <th className="p-3">Recipient</th>
                      <th className="p-3">Result</th>
                      <th className="p-3">Crossmatched</th>
                      <th className="p-3">Issue Status</th>
                      <th className="p-3">Adverse Reactions</th>
                      <th className="p-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {crossmatches.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-muted-foreground">
                          <TestTube className="h-8 w-8 mx-auto mb-2 opacity-30 text-rose-500" />
                          No crossmatches recorded yet. Crossmatch an available unit from the Inventory tab.
                        </td>
                      </tr>
                    ) : (
                      crossmatches.map((xm) => {
                        const isIssuable =
                          !xm.issued_at &&
                          xm.compatibility_result === "compatible" &&
                          (xm.unit_status === "reserved" || xm.unit_status === "available");
                        return (
                          <tr key={xm.id} className="hover:bg-muted/30">
                            <td className="p-3">
                              <div className="font-mono font-bold text-foreground">
                                {xm.bag_number || xm.unit_id.slice(0, 8).toUpperCase()}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {formatComponentType(xm.component_type)}
                              </div>
                            </td>
                            <td className="p-3">
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-black bg-rose-500/10 text-rose-600 dark:text-rose-400">
                                {formatBloodGroup(xm.blood_group || "")}
                              </span>
                            </td>
                            <td className="p-3">
                              <div className="font-semibold text-foreground">
                                {xm.patient_name || "Patient"}
                              </div>
                              <div className="text-[11px] font-mono text-muted-foreground">
                                {xm.patient_uhid || xm.patient_id.slice(0, 8)}
                              </div>
                            </td>
                            <td className="p-3">
                              <span
                                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold capitalize ${
                                  xm.compatibility_result === "compatible"
                                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                    : "bg-destructive/10 text-destructive"
                                }`}
                              >
                                {xm.compatibility_result}
                              </span>
                            </td>
                            <td className="p-3 font-mono text-muted-foreground">
                              {formatDateTime(xm.crossmatched_at)}
                            </td>
                            <td className="p-3">
                              {xm.issued_at ? (
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-bold text-blue-700 dark:text-blue-400">
                                    <CheckCircle2 className="h-3 w-3" /> Issued
                                  </span>
                                  <div className="text-[10px] font-mono text-muted-foreground">
                                    {formatDateTime(xm.issued_at)}
                                  </div>
                                </div>
                              ) : xm.compatibility_result === "compatible" ? (
                                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                                  Reserved — Awaiting Issue
                                </span>
                              ) : (
                                <span className="text-muted-foreground">Not Issuable</span>
                              )}
                            </td>
                            <td className="p-3 max-w-[220px]">
                              {xm.adverse_reactions ? (
                                <div className="rounded-lg bg-destructive/10 border border-destructive/20 px-2 py-1 text-[11px] text-destructive whitespace-pre-wrap">
                                  {xm.adverse_reactions}
                                </div>
                              ) : (
                                <span className="text-muted-foreground">None reported</span>
                              )}
                            </td>
                            <td className="p-3 text-right">
                              {canIssueOrLogReaction && isIssuable ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setIssueTarget(xm);
                                    setIssueDestination("");
                                    setIssueNotes("");
                                    setIssueError(null);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
                                >
                                  <Send className="h-3 w-3" /> Issue Unit
                                </button>
                              ) : canIssueOrLogReaction && xm.issued_at ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReactionTarget(xm);
                                    setReactionSeverity("mild");
                                    setReactionText("");
                                    setReactionError(null);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg border border-destructive/40 bg-destructive/5 px-2.5 py-1 text-xs font-semibold text-destructive hover:bg-destructive/10"
                                >
                                  <ShieldAlert className="h-3 w-3" /> Log Reaction
                                </button>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* Crossmatch Modal */}
      <BloodCrossmatchModal
        key={selectedUnitForXm?.id || "closed"}
        isOpen={!!selectedUnitForXm}
        onClose={() => setSelectedUnitForXm(null)}
        unit={selectedUnitForXm}
        onSuccess={loadData}
      />

      {/* Issue Reserved Crossmatch Modal */}
      {issueTarget && (
        <Overlay onClose={() => { if (!issueBusy) setIssueTarget(null); }} labelledBy="window-title-bloodbankpage-1">
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-border">
              <h3 id="window-title-bloodbankpage-1" className="text-base font-bold text-foreground">
                Issue Crossmatched Blood Unit
              </h3>
              <button
                type="button"
                onClick={() => setIssueTarget(null)}
                disabled={issueBusy}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Unit <span className="font-mono font-bold text-foreground">{issueTarget.bag_number}</span>{" "}
              ({formatBloodGroup(issueTarget.blood_group || "")}) for{" "}
              <span className="font-semibold text-foreground">{issueTarget.patient_name}</span>
            </p>
            {issueError && (
              <div className="mt-3 flex items-center gap-2 rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{issueError}</span>
              </div>
            )}
            <form onSubmit={handleConfirmIssue} className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase mb-1">
                  Destination Ward / OT / Bed *
                </label>
                <input
                  type="text"
                  required
                  value={issueDestination}
                  onChange={(e) => setIssueDestination(e.target.value)}
                  placeholder="e.g. Surgical Ward 2, Bed 14 / OT-1"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase mb-1">
                  Issue Notes
                </label>
                <textarea
                  rows={2}
                  value={issueNotes}
                  onChange={(e) => setIssueNotes(e.target.value)}
                  placeholder="Collected by, cold-chain check, bedside verification..."
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-border">
                <button
                  type="button"
                  onClick={() => setIssueTarget(null)}
                  disabled={issueBusy}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={issueBusy}
                  className="rounded-lg bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
                >
                  {issueBusy ? "Issuing..." : "Confirm Issue"}
                </button>
              </div>
            </form>
          </div>
        </Overlay>
      )}

      {/* Haemovigilance Adverse Reaction Modal */}
      {reactionTarget && (
        <Overlay onClose={() => { if (!reactionBusy) setReactionTarget(null); }} labelledBy="window-title-bloodbankpage-2">
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-border">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-5 w-5 text-destructive" />
                <h3 id="window-title-bloodbankpage-2" className="text-base font-bold text-foreground">
                  Log Transfusion Reaction
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setReactionTarget(null)}
                disabled={reactionBusy}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Unit <span className="font-mono font-bold text-foreground">{reactionTarget.bag_number}</span>{" "}
              issued to <span className="font-semibold text-foreground">{reactionTarget.patient_name}</span>
            </p>
            {reactionError && (
              <div className="mt-3 flex items-center gap-2 rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{reactionError}</span>
              </div>
            )}
            <form onSubmit={handleRecordReaction} className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase mb-1">
                  Severity
                </label>
                <select
                  value={reactionSeverity}
                  onChange={(e) =>
                    setReactionSeverity(e.target.value as "mild" | "moderate" | "severe" | "life_threatening")
                  }
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs"
                >
                  <option value="mild">Mild (urticaria, low-grade fever)</option>
                  <option value="moderate">Moderate (febrile non-haemolytic, rigors)</option>
                  <option value="severe">Severe (haemolytic, hypotension, dyspnoea)</option>
                  <option value="life_threatening">Life-threatening (anaphylaxis, TRALI)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase mb-1">
                  Clinical Findings & Immediate Action *
                </label>
                <textarea
                  rows={3}
                  required
                  value={reactionText}
                  onChange={(e) => setReactionText(e.target.value)}
                  placeholder="Describe symptoms, vitals, time of onset, transfusion stopped, workup sent..."
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-border">
                <button
                  type="button"
                  onClick={() => setReactionTarget(null)}
                  disabled={reactionBusy}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={reactionBusy}
                  className="rounded-lg bg-destructive px-4 py-1.5 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
                >
                  {reactionBusy ? "Saving..." : "Record Reaction"}
                </button>
              </div>
            </form>
          </div>
        </Overlay>
      )}
    </PageShell>
  );
}
