"use client";

import { toast } from "@/components/ui/toast";
import { useEffect, useRef, useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import {
  AlertTriangle,
  CheckCircle2,
  Droplet,
  FileCheck,
  Search,
  TestTube,
  X,
} from "lucide-react";
import { crossmatchBlood, issueBloodUnit } from "../api";
import { formatBloodGroup, type BloodCrossmatch, type BloodUnit } from "../types";
import { api } from "@/lib/api";
import { useClinicalWrite } from "@/lib/useClinicalWrite";
import { useLocale, translate } from "@/lib/i18n";

interface BloodCrossmatchModalProps {
  isOpen: boolean;
  onClose: () => void;
  unit: BloodUnit | null;
  onSuccess: () => void;
}

export function BloodCrossmatchModal({
  isOpen,
  onClose,
  unit,
  onSuccess,
}: BloodCrossmatchModalProps) {
  const { t } = useLocale();
  const [patientSearch, setPatientSearch] = useState("");
  const [selectedPatient, setSelectedPatient] = useState<{
    id: string;
    uhid: string;
    full_name: string;
  } | null>(null);

  const [compatibility, setCompatibility] = useState<"compatible" | "incompatible" | "">("");
  const [recipientBloodGroup, setRecipientBloodGroup] = useState("");
  const [notes, setNotes] = useState("");
  const [issueDirectly, setIssueDirectly] = useState(false);
  const [issuedToWard, setIssuedToWard] = useState("");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completedSlip, setCompletedSlip] = useState<string | null>(null);
  const searchSequence = useRef(0);
  const mounted = useRef(true);
  const matchWrite = useClinicalWrite();
  const issueWrite = useClinicalWrite();
  const savedMatch = useRef<BloodCrossmatch | null>(null);
  const [matchSaved, setMatchSaved] = useState(false);
  const uncertain = matchWrite.retryPending || issueWrite.retryPending;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; searchSequence.current += 1; };
  }, []);

  const clearRecipient = () => {
    if (isSubmitting || uncertain || savedMatch.current) return;
    searchSequence.current += 1;
    setSelectedPatient(null);
    setCompatibility("");
    setRecipientBloodGroup("");
    setIssueDirectly(false);
    setNotes("");
    setIssuedToWard("");
    setError(null);
  };

  if (!isOpen || !unit) return null;

  const handlePatientSearch = async () => {
    if (!patientSearch.trim()) return;
    const request = ++searchSequence.current;
    setError(null);
    try {
      const isDigits = /^\d+$/.test(patientSearch.trim());
      const body = isDigits
        ? { mobile: patientSearch.trim(), page: 1, page_size: 5 }
        : { uhid: patientSearch.trim(), page: 1, page_size: 5 };
      const res = await api<{
        items: Array<{
          id: string;
          uhid: string;
          full_name?: string;
          first_name?: string;
          last_name?: string;
        }>;
      }>("/patients/search", {
        method: "POST",
        idempotencyKey: null,
        body: JSON.stringify(body),
      });
      if (!mounted.current || request !== searchSequence.current) return;
      if (res?.items?.length === 1) {
        const p = res.items[0];
        setSelectedPatient({
          id: p.id,
          uhid: p.uhid,
          full_name: p.full_name || `${p.first_name || ""} ${p.last_name || ""}`.trim() || t("common.patient"),
        });
      } else {
        setError(t("bloodBank.crossmatch.errExactUhid"));
      }
    } catch (err: unknown) {
      if (!mounted.current || request !== searchSequence.current) return;
      setError(err instanceof Error ? err.message : t("bloodBank.crossmatch.errSearchFailed"));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || !mounted.current) return;
    setError(null);

    if (!selectedPatient || !compatibility) {
      setError(t("bloodBank.crossmatch.errSelectPatient"));
      return;
    }

    try {
      setIsSubmitting(true);
      const xm = savedMatch.current ?? await matchWrite.run({
        patient_id: selectedPatient.id,
        unit_id: unit.id,
        compatibility_result: compatibility,
        ...(recipientBloodGroup ? { recipient_blood_group: recipientBloodGroup } : {}),
        notes: notes.trim() || null,
      }, async (payload, key) => {
        const result = await crossmatchBlood(payload, key);
        if (result.patient_id !== payload.patient_id || result.unit_id !== payload.unit_id)
          throw new Error(translate("bloodBank.msg.crossmatchDidNotMatchTheSelected"));
        return result;
      });
      if (!mounted.current) return;
      if (xm.patient_id !== selectedPatient.id || xm.unit_id !== unit.id)
        throw new Error(translate("bloodBank.msg.theSavedCrossmatchBelongsToA"));
      savedMatch.current = xm;
      setMatchSaved(true);

      if (compatibility === "compatible" && issueDirectly) {
        const issued = await issueWrite.run({
          crossmatch_id: xm.id,
          notes: [issuedToWard.trim() && translate("bloodBank.msg.destinationValue", undefined, { value: issuedToWard.trim() }), notes.trim()].filter(Boolean).join("\n") || null,
        }, async (payload, key) => {
          const result = await issueBloodUnit(payload, key);
          if (!result.issued_at || result.id !== xm.id)
            throw new Error(translate("bloodBank.msg.issueWasNotConfirmedByThe"));
          return result;
        });
        if (!mounted.current) return;
        setCompletedSlip(issued.id);
      } else {
        toast.success(t("bloodBank.msg.crossmatchSaved"));
        onSuccess();
        onClose();
      }
    } catch (err: unknown) {
      if (mounted.current) {
        setError(err instanceof Error ? err.message : t("bloodBank.crossmatch.errFailed"));
      }
    } finally {
      if (mounted.current) setIsSubmitting(false);
    }
  };

  return (
    <Overlay onClose={onClose} labelledBy="crossmatch-window-title">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-card p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
        <div className="flex items-center justify-between pb-4 border-b border-border">
          <div className="flex items-center gap-2">
            <TestTube className="h-5 w-5 text-primary" />
            <div>
              <h3 id="crossmatch-window-title" className="text-lg font-bold text-card-foreground">{t("bloodBank.crossmatch.title")}</h3>
              <p className="text-xs text-muted-foreground">{t("bloodBank.crossmatch.subtitle")}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={isSubmitting || uncertain}
            aria-label={t("bloodBank.crossmatch.closeAria")}
            className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {completedSlip ? (
          <div className="mt-6 text-center space-y-4 p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/20">
            <CheckCircle2 className="h-12 w-12 mx-auto text-emerald-500" />
            <div>
              <h4 className="font-bold text-base text-foreground">{t("bloodBank.crossmatch.issuedTitle")}</h4>
              <p className="text-xs text-muted-foreground mt-1">
                {t("bloodBank.crossmatch.issuedTo", { destination: issuedToWard })}
              </p>
              <div className="mt-3 inline-block rounded-lg bg-background px-4 py-2 border border-border">
                <span className="text-xs text-muted-foreground block font-medium">{t("bloodBank.crossmatch.recordId")}</span>
                <span className="font-mono text-sm font-black text-primary">{completedSlip}</span>
              </div>
            </div>
            <button
              onClick={() => {
                onSuccess();
                onClose();
              }}
              className="w-full rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary/90 transition-colors"
            >
              {t("bloodBank.crossmatch.done")}
            </button>
          </div>
        ) : (
          <>
            {/* Unit Details Preview */}
            <div className="mt-4 flex items-center justify-between p-3 rounded-xl bg-muted/40 border border-border text-xs">
              <div className="flex items-center gap-2">
                <Droplet className="h-4 w-4 text-rose-500" />
                <div>
                  <span className="font-mono font-bold text-foreground">
                    {unit.bag_number || unit.unit_number || unit.id.slice(0, 8).toUpperCase()}
                  </span>
                  <span className="text-muted-foreground ml-2 capitalize">
                    {(unit.component_type || t("bloodBank.notRecorded")).replace(/_/g, " ")} ({unit.volume_ml}{" "}{t("bloodBank.ui.ml")}</span>
                </div>
              </div>
              <span className="font-black px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400">
                {formatBloodGroup(unit.blood_group, unit.rh_factor)}
              </span>
            </div>

            {error && (
              <div className="mt-4 flex items-center gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive border border-destructive/20">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-4">
              <fieldset disabled={isSubmitting || uncertain || matchSaved} className="space-y-4">
              {/* Patient Selection */}
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                  {t("bloodBank.crossmatch.recipient")}
                </label>
                {selectedPatient ? (
                  <div className="flex items-center justify-between p-2.5 rounded-lg border border-primary/40 bg-primary/5 text-xs">
                    <div>
                      <span className="font-bold text-foreground">{selectedPatient.full_name}</span>
                        <span className="text-muted-foreground font-mono ml-2">
                          {t("field.uhid")}: {selectedPatient.uhid}
                        </span>
                    </div>
                    <button
                      type="button"
                      onClick={clearRecipient}
                      className="text-xs text-primary underline font-medium"
                    >
                      {t("bloodBank.crossmatch.change")}
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder={t("bloodBank.crossmatch.searchPlaceholder")}
                      value={patientSearch}
                      onChange={(e) => { searchSequence.current += 1; setPatientSearch(e.target.value); }}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                    <button
                      type="button"
                      onClick={handlePatientSearch}
                      aria-label={t("bloodBank.crossmatch.searchPatient")}
                      className="rounded-lg bg-secondary px-3 py-2 text-xs font-semibold text-secondary-foreground hover:bg-secondary/80 transition-colors shrink-0"
                    >
                      <Search className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* Recipient Blood Group Verification (Optional ABO/Rh safety guard) */}
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                  Recipient Blood Group (ABO/Rh Safety Check)
                </label>
                <select
                  value={recipientBloodGroup}
                  onChange={(e) => setRecipientBloodGroup(e.target.value)}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  <option value="">Not specified (use recorded group if available)</option>
                  {["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"].map((bg) => (
                    <option key={bg} value={bg}>
                      {bg}
                    </option>
                  ))}
                </select>
              </div>

              {/* Compatibility Result */}
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                  {t("bloodBank.crossmatch.compatibilityResult")}
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label
                    className={`cursor-pointer flex items-center justify-center gap-2 p-3 rounded-xl border text-xs font-semibold transition-all ${
                      compatibility === "compatible"
                        ? "border-emerald-500 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 ring-1 ring-emerald-500"
                        : "border-border text-muted-foreground hover:border-border/80"
                    }`}
                  >
                    <input
                      type="radio"
                      name="compat"
                      value="compatible"
                      checked={compatibility === "compatible"}
                      onChange={() => setCompatibility("compatible")}
                      className="sr-only"
                    />
                    <CheckCircle2 className="h-4 w-4" />
                    {t("bloodBank.crossmatch.compatible")}
                  </label>

                  <label
                    className={`cursor-pointer flex items-center justify-center gap-2 p-3 rounded-xl border text-xs font-semibold transition-all ${
                      compatibility === "incompatible"
                        ? "border-destructive bg-destructive/10 text-destructive ring-1 ring-destructive"
                        : "border-border text-muted-foreground hover:border-border/80"
                    }`}
                  >
                    <input
                      type="radio"
                      name="compat"
                      value="incompatible"
                      checked={compatibility === "incompatible"}
                      onChange={() => setCompatibility("incompatible")}
                      className="sr-only"
                    />
                    <AlertTriangle className="h-4 w-4" />
                    {t("bloodBank.crossmatch.incompatible")}
                  </label>
                </div>
              </div>

              {/* Immediate Issue Option */}
              {compatibility === "compatible" && (
                <div className="p-3 rounded-xl border border-border bg-muted/20 space-y-2 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer font-semibold text-foreground">
                    <input
                      type="checkbox"
                      checked={issueDirectly}
                      onChange={(e) => setIssueDirectly(e.target.checked)}
                      className="rounded border-input text-primary focus:ring-primary"
                    />
                    <span>{t("bloodBank.crossmatch.issueDirectly")}</span>
                  </label>

                  {issueDirectly && (
                    <div className="pt-2">
                      <label className="block text-[11px] text-muted-foreground font-medium mb-1">
                        {t("bloodBank.crossmatch.destination")}
                      </label>
                      <input
                        type="text"
                        value={issuedToWard}
                        onChange={(e) => setIssuedToWard(e.target.value)}
                        placeholder={t("bloodBank.crossmatch.destinationPlaceholder")}
                        className="w-full rounded-lg border border-input bg-background px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                        required
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Notes */}
              <div>
                <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                  {t("bloodBank.crossmatch.labObservations")}
                </label>
                <textarea
                  rows={2}
                  placeholder={t("bloodBank.crossmatch.notesPlaceholder")}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              </fieldset>
              {matchSaved && !completedSlip && (
                <p role="status" className="mt-3 text-xs">{t("bloodBank.crossmatch.matchSavedHint")}</p>
              )}
              <div className="flex items-center justify-end gap-3 pt-4 border-t border-border">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isSubmitting || uncertain}
                  className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !selectedPatient || !compatibility}
                  className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
                >
                  <FileCheck className="h-4 w-4" />
                  {isSubmitting
                    ? t("bloodBank.crossmatch.saving")
                    : uncertain
                      ? t("forms.renderer.retrySave")
                      : matchSaved
                        ? t("bloodBank.crossmatch.retryIssue")
                        : issueDirectly
                          ? t("bloodBank.crossmatch.crossmatchAndIssue")
                          : t("bloodBank.crossmatch.saveResult")}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </Overlay>
  );
}
