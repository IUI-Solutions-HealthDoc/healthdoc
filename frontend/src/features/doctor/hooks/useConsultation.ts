"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { toast } from "@/components/ui/toast";
import { newIdempotencyKey } from "@/lib/api";
import { translate, useLocale } from "@/lib/i18n";
import { draftFingerprint } from "@/lib/resilience.mjs";
import { useUnsavedChanges } from "@/lib/useUnsavedChanges";
import {
  completeEncounter,
  createEncounter,
  getEncounterForVisit,
  updateEncounter,
} from "../api";
import { StaleWriteError } from "../types";
import type {
  ActiveEncounter,
  EncounterContext,
  EncounterType,
  NoteStatus,
  UpdateEncounterInput,
} from "../types";
import type { SoapNote } from "../components/SoapNotePanel";

export type ConsultationStatus = "draft" | "saved" | "completed";

const EMPTY_SOAP: SoapNote = { subjective: "", objective: "", assessment: "", plan: "" };

/** Owns the one persisted encounter for this visit and restores it on reload. */
export function useConsultation(context: EncounterContext) {
  const { t } = useLocale();
  const [encounter, setEncounter] = useState<ActiveEncounter | null>(null);
  const [startedAt, setStartedAt] = useState(() => new Date().toISOString());
  const [createKey, setCreateKey] = useState(() => newIdempotencyKey());
  const [loading, setLoading] = useState(true);
  const [encounterType, setEncounterType] = useState<EncounterType>("consultation");
  const [chiefComplaint, setChiefComplaint] = useState("");
  const [status, setStatus] = useState<ConsultationStatus>("draft");
  const [saving, setSaving] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [soap, setSoap] = useState<SoapNote>(EMPTY_SOAP);
  const [noteStatus, setNoteStatus] = useState<NoteStatus>("pending");
  const [conflict, setConflict] = useState<UpdateEncounterInput | null>(null);
  const [lastSavedFingerprint, setLastSavedFingerprint] = useState<string | null>(null);
  const [autoSaveStatus, setAutoSaveStatus] = useState<"idle" | "pending" | "saving" | "saved" | "failed">("idle");
  const autoSaveStatusRef = useRef(autoSaveStatus);
  useEffect(() => {
    autoSaveStatusRef.current = autoSaveStatus;
  }, [autoSaveStatus]);
  const hydrated = useRef(false);

  const fingerprint = useMemo(
    () => draftFingerprint({ encounterType, chiefComplaint, soap }),
    [chiefComplaint, encounterType, soap],
  );
  const dirty = hydrated.current && fingerprint !== lastSavedFingerprint && status !== "completed";
  useUnsavedChanges(dirty || saving);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void getEncounterForVisit(context.visit_id, context.patient_id)
      .then((existing) => {
        if (cancelled) return;
        // On a ward round the doctor goes on with their own open note. Anything
        // else on this visit is finished or a colleague's, so a new one starts.
        const ownOpenNote =
          existing && !existing.ended_at && existing.provider_user_id === context.provider_user_id;
        if (!existing || (context.ward_round && !ownOpenNote)) {
          const type: EncounterType = context.ward_round ? "ward_round" : context.emergency ? "emergency" : "consultation";
          setEncounterType(type);
          // The complaint from triage, for the doctor to check and save.
          // Whatever was typed before this answer arrived stays.
          if (!context.ward_round) setChiefComplaint((typed) => typed || (context.triage_complaint ?? ""));
          setLastSavedFingerprint(
            draftFingerprint({ encounterType: type, chiefComplaint: "", soap: EMPTY_SOAP }),
          );
          return;
        }
        setEncounter(existing);
        setEncounterType(existing.encounter_type ?? "consultation");
        setChiefComplaint((typed) => existing.chief_complaint || typed);
        setSoap({
          subjective: existing.subjective ?? "",
          objective: existing.objective ?? "",
          assessment: existing.assessment ?? "",
          plan: existing.plan ?? "",
        });
        setNoteStatus(existing.note_status);
        setStatus(existing.ended_at ? "completed" : "saved");
        setLastSavedFingerprint(
          draftFingerprint({
            encounterType: existing.encounter_type ?? "consultation",
            chiefComplaint: existing.chief_complaint ?? "",
            soap: {
              subjective: existing.subjective ?? "",
              objective: existing.objective ?? "",
              assessment: existing.assessment ?? "",
              plan: existing.plan ?? "",
            },
          }),
        );
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          toast.error(
            error instanceof Error ? error.message : translate("doctor.toast.restoreConsultationFailed"),
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          hydrated.current = true;
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
    // Not on `t`: it changes with the language, and loading the note again
    // threw away what the doctor had typed since the last save.
  }, [context.patient_id, context.provider_user_id, context.visit_id, context.ward_round, context.emergency, context.triage_complaint]);

  /** After a finished round: an empty note for the next one. */
  const startNextRound = useCallback(() => {
    setEncounter(null);
    setStartedAt(new Date().toISOString());
    setCreateKey(newIdempotencyKey());
    setEncounterType("ward_round");
    setChiefComplaint("");
    setSoap(EMPTY_SOAP);
    setNoteStatus("pending");
    setConflict(null);
    setAutoSaveStatus("idle");
    setLastSavedFingerprint(
      draftFingerprint({ encounterType: "ward_round", chiefComplaint: "", soap: EMPTY_SOAP }),
    );
    setStatus("draft");
  }, []);

  const patchSoap = useCallback(
    (patch: Partial<SoapNote>) => setSoap((previous) => ({ ...previous, ...patch })),
    [],
  );

  const canComplete = useMemo(
    () => status === "saved" && encounter !== null,
    [encounter, status],
  );
  const canWriteChildren = status === "saved" && encounter !== null;

  const saveEncounter = useCallback(async (quiet = false) => {
    if (chiefComplaint.trim() === "") {
      if (!quiet) toast.error(t("doctor.toast.chiefComplaintRequired"));
      return false;
    }
    setSaving(true);
    if (quiet) setAutoSaveStatus("saving");
    try {
      let current = encounter;
      if (!current) {
        current = await createEncounter(
          {
            visit_id: context.visit_id,
            provider_user_id: context.provider_user_id,
            encounter_type: encounterType,
            chief_complaint: chiefComplaint.trim(),
            started_at: startedAt,
          },
          context.patient_id,
          createKey,
        );
        // Preserve the real id even if the following SOAP PATCH fails. A retry
        // must update this row, never POST a duplicate encounter.
        setEncounter(current);
      }

      const saved = await updateEncounter(current, {
        ...soap,
        encounter_type: encounterType,
        chief_complaint: chiefComplaint.trim(),
        note_status: "stored",
      });
      setEncounter(saved);
      setConflict(null);
      setNoteStatus(saved.note_status);
      setStatus("saved");
      setLastSavedFingerprint(fingerprint);
      setAutoSaveStatus("saved");
      if (!quiet) toast.success(t("doctor.toast.encounterSaved"));
      return true;
    } catch (error) {
      if (error instanceof StaleWriteError) {
        setConflict(error.serverCopy);
        setNoteStatus("failed");
        toast.error(t("doctor.toast.staleEncounterConflict"));
        setAutoSaveStatus("failed");
        return false;
      }
      setAutoSaveStatus("failed");
      if (!quiet) toast.error(error instanceof Error ? error.message : t("doctor.toast.saveEncounterFailed"));
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    chiefComplaint,
    context.patient_id,
    context.provider_user_id,
    context.visit_id,
    createKey,
    encounter,
    encounterType,
    fingerprint,
    soap,
    startedAt,
    t,
  ]);

  useEffect(() => {
    if (!dirty || loading || saving || completing || conflict || chiefComplaint.trim() === "") {
      return;
    }
    // Only when it changes: setting it again on every key made React stop with
    // "maximum update depth" and drop a letter when somebody typed very fast.
    if (autoSaveStatusRef.current !== "pending") setAutoSaveStatus("pending");
    const timer = window.setTimeout(() => {
      void saveEncounter(true);
    }, 3_000);
    return () => window.clearTimeout(timer);
  }, [chiefComplaint, completing, conflict, dirty, loading, saveEncounter, saving]);

  const complete = useCallback(async () => {
    if (!encounter) return;
    setCompleting(true);
    try {
      const completed = await completeEncounter(encounter, new Date().toISOString());
      setEncounter(completed);
      setStatus("completed");
      toast.success(t(encounterType === "ward_round" ? "doctor.toast.wardRoundCompleted" : "doctor.toast.consultationCompleted"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("doctor.toast.completeConsultationFailed"));
    } finally {
      setCompleting(false);
    }
  }, [encounter, encounterType, t]);

  return {
    encounter,
    startedAt: encounter?.started_at ?? startedAt,
    loading,
    encounterType,
    setEncounterType,
    chiefComplaint,
    setChiefComplaint,
    status,
    saving,
    completing,
    canComplete,
    canWriteChildren,
    saveEncounter,
    complete,
    startNextRound,
    soap,
    patchSoap,
    noteStatus,
    conflict,
    dirty,
    autoSaveStatus,
  };
}
