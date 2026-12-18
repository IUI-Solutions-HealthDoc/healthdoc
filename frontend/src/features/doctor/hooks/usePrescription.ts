"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { toast } from "@/components/ui/toast";
import { newIdempotencyKey } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { checkAllergies, createPrescription } from "../api";
import { listPrescriptions, type SavedPrescription } from "../api/prescriptions";
import { ALLERGY_OVERRIDE_REASON_MIN, FREQUENCIES_WITHOUT_DURATION } from "../constants";
import type {
  ActiveEncounter,
  DraftPrescriptionItem,
  EncounterContext,
  Medicine,
  AllergyAlert,
} from "../types";

const SC_INSULIN_RE =
  /\b(lantus|glargine|detemir|degludec|aspart|lispro|mixtard|humalog|novorapid|tresiba|toujeo|levemir|novomix|apidra|insulatard|insulin)\b/i;

function inferDefaultRoute(m: Medicine): string {
  const form = String(m.form ?? "").toLowerCase();
  const text = `${m.name} ${m.generic_name ?? ""}`;
  if (SC_INSULIN_RE.test(text)) return "sc";
  if (form === "injection" || /\binj\.?\b|injection/i.test(m.name)) return "iv";
  if (form === "inhaler" || /\b(inhaler|rotacap|respule|nebuli[sz]er)\b/i.test(text)) {
    return "inhaled";
  }
  if (form === "drops" || /\b(eye\s*drop|ophthalmic|ear\s*drop|drops)\b/i.test(text)) {
    return "ophthalmic";
  }
  if (
    form === "ointment" ||
    form === "cream" ||
    /\b(ointment|cream|gel|lotion)\b/i.test(text)
  ) {
    return "topical";
  }
  return "oral";
}

function itemFromMedicine(m: Medicine): DraftPrescriptionItem {
  return {
    tempId: crypto.randomUUID(),
    medicine_item_id: m.id,
    medicine_name: m.name,
    ingredient_code: m.ingredient_code,
    generic_name: m.generic_name,
    strength: m.strength,
    form: m.form,
    is_controlled_drug: m.is_controlled_drug,
    dosage: "",
    frequency: "OD",
    duration_days: 5,
    route: inferDefaultRoute(m),
    instructions: "",
  };
}

export function usePrescription(encounter: ActiveEncounter, context: EncounterContext) {
  const { t } = useLocale();
  const [items, setItems] = useState<DraftPrescriptionItem[]>([]);
  const [notes, setNotes] = useState("");
  const [alerts, setAlerts] = useState<AllergyAlert[]>([]);
  const [checking, setChecking] = useState(false);
  const [overrideReason, setOverrideReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedPrescriptions, setSavedPrescriptions] = useState<SavedPrescription[]>([]);
  const [interactionWarnings, setInteractionWarnings] = useState<string[]>([]);
  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  useEffect(() => {
    let live = true;
    void listPrescriptions(encounter.id)
      .then((rows) => {
        if (live) setSavedPrescriptions(rows);
      })
      .catch(() => {
        // Non-blocking: draft editor remains usable even if history fetch fails
      });
    return () => {
      live = false;
    };
  }, [encounter.id]);

  // Re-check allergies whenever the item set changes. One call per item, on
  // ingredient_code — matching a stock item would let a second brand of the same
  // ingredient through for a patient who reacts to the first.
  useEffect(() => {
    let live = true;
    if (items.length === 0) {
      setAlerts([]);
      return;
    }
    setChecking(true);
    void Promise.all(
      items.map((i) => checkAllergies(context.patient_id, i.medicine_name, i.ingredient_code)),
    )
      .then((results) => {
        if (live) setAlerts(results.filter((r): r is AllergyAlert => r !== null));
      })
      .finally(() => {
        if (live) setChecking(false);
      });
    return () => {
      live = false;
    };
  }, [items, context.patient_id]);

  const addMedicine = useCallback((m: Medicine) => {
    setItems((prev) =>
      prev.some(
        (i) =>
          i.medicine_item_id === m.id ||
          i.medicine_name.trim().toLowerCase() === m.name.trim().toLowerCase(),
      )
        ? prev
        : [...prev, itemFromMedicine(m)],
    );
  }, []);

  const updateItem = useCallback(
    (tempId: string, patch: Partial<DraftPrescriptionItem>) =>
      setItems((prev) =>
        prev.map((i) => {
          if (i.tempId !== tempId) return i;
          const next = { ...i, ...patch };
          // As-needed / single-dose frequencies carry no duration.
          if (patch.frequency && FREQUENCIES_WITHOUT_DURATION.includes(patch.frequency as never)) {
            next.duration_days = undefined;
          }
          return next;
        }),
      ),
    [],
  );

  const removeItem = useCallback(
    (tempId: string) => setItems((prev) => prev.filter((i) => i.tempId !== tempId)),
    [],
  );

  /** Anaphylaxis: cannot be prescribed at all, no override at any length. */
  const hasBlocking = alerts.some((a) => a.kind === "block");
  /** A non-anaphylaxis allergy: prescribable, but only with a written reason. */
  const needsOverride = alerts.some((a) => a.kind === "override_required");
  const overrideOk =
    !needsOverride || overrideReason.trim().length >= ALLERGY_OVERRIDE_REASON_MIN;

  const save = useCallback(async () => {
    if (items.length === 0) {
      toast.error(t("doctor.toast.addMedicineRequired"));
      return;
    }
    const incomplete = items.find((i) => i.dosage.trim() === "");
    if (incomplete) {
      toast.error(t("doctor.toast.enterDosageFor", { name: incomplete.medicine_name }));
      return;
    }
    // A bare number ("45") reads as mg or mL, a tenfold difference on an
    // injection; the server refuses it too (orders/schemas.py).
    const unitless = items.find((i) => /^[\d.,/\s-]+$/.test(i.dosage.trim()));
    if (unitless) {
      toast.error(`Add the unit to the dose for ${unitless.medicine_name} (e.g. 500 mg, 2 mL, 1 tab).`);
      return;
    }

    const payload = {
      encounter_id: encounter.id,
      notes: notes.trim() || undefined,
      items: items.map((i) => ({
        medicine_item_id: i.medicine_item_id,
        medicine_name: i.medicine_name,
        // Only attach the reason to items that actually needed an override.
        override_reason: alerts.some(
          (a) => a.kind === "override_required" && a.medicine_name === i.medicine_name,
        )
          ? overrideReason.trim()
          : undefined,
        dosage: i.dosage,
        frequency: i.frequency,
        duration_days: i.duration_days,
        route: i.route,
        instructions: i.instructions,
      })),
    };

    const signature = JSON.stringify(payload);
    if (idempotencyRef.current?.signature !== signature) {
      idempotencyRef.current = { signature, key: newIdempotencyKey() };
    }

    setSaving(true);
    try {
      const saved = await createPrescription(payload, idempotencyRef.current.key);
      const warnings = saved.interaction_warnings ?? [];
      setInteractionWarnings(warnings);
      warnings.forEach((warning) => toast.warning(warning));
      setSavedPrescriptions((prev) =>
        prev.some((p) => p.id === saved.id) ? prev : [saved, ...prev],
      );
      setItems([]);
      setNotes("");
      setOverrideReason("");
      idempotencyRef.current = null;
      // Real write — POST /orders/prescriptions. No localOnly() suffix.
      toast.success(t("doctor.toast.prescriptionSaved"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("doctor.toast.savePrescriptionFailed"));
    } finally {
      setSaving(false);
    }
  }, [alerts, encounter, items, notes, overrideReason, t]);

  return {
    items,
    notes,
    setNotes,
    alerts,
    checking,
    hasBlocking,
    needsOverride,
    overrideReason,
    setOverrideReason,
    overrideOk,
    saving,
    savedPrescriptions,
    interactionWarnings,
    addMedicine,
    updateItem,
    removeItem,
    save,
  };
}
