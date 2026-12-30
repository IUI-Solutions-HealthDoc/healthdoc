"use client";

import { PaediatricDoseNotice } from "@/components/common/PaediatricDoseNotice";
import Link from "next/link";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { PageHeading } from "@/components/common/PageHeading";
import {
  createDispense,
  getPrescription,
  getPrescriptionDispenses,
  searchMedicines,
} from "@/features/pharmacy/api";
import type { ApproverCandidate } from "@/features/inventory/types";
import { ExpiryTracker } from "@/features/pharmacy/ExpiryTracker";
import { WitnessPicker } from "@/features/pharmacy/WitnessPicker";
import type {
  DispenseInput,
  DispenseResult,
  MedicineSearchResult,
  PrescriptionDetail,
  PrescriptionDispenseHistory,
  PrescriptionItem,
} from "@/features/pharmacy/types";
import { ApiError, apiErrorCode, formatDateTime, newIdempotencyKey } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/format-quantity";
import { PatientAllergyBanner } from "@/features/doctor/components/PatientAllergyBanner";
import { frequencyLabel, routeLabel } from "@/features/doctor/lib/formatters";
import { medicineEnded, StoppedNote } from "@/features/prescriptions/StopMedicine";
import { dispenseStatusKey } from "@/features/pharmacy/dispense-status";
import { useLocale, translate } from "@/lib/i18n";
import { medicineWithStrength } from "@/lib/medicine-name";
import { sexLabel } from "@/lib/sex-label";

interface LineDraft {
  quantity: string;
  manualBatch: boolean;
  batchId: string;
  substitute: boolean;
  substituteTerm: string;
  substituteItemId: string;
  substituteReason: string;
  allergyOverrideReason: string;
  interactionOverrideReason: string;
  quantityOverrideReason: string;
}

const emptyLine = (): LineDraft => ({
  quantity: "",
  manualBatch: false,
  batchId: "",
  substitute: false,
  substituteTerm: "",
  substituteItemId: "",
  substituteReason: "",
  allergyOverrideReason: "",
  interactionOverrideReason: "",
  quantityOverrideReason: "",
});

function MedicineLabel({
  medicine,
  availableLabel,
}: {
  medicine: MedicineSearchResult;
  availableLabel: string;
}) {
  return (
    <>
      {medicineWithStrength(medicine.name, medicine.strength)}
      {medicine.form ? ` · ${medicine.form}` : ""}
      {` (${formatQuantity(medicine.total_available_quantity)} ${availableLabel})`}
    </>
  );
}

function DispenseLine({
  item,
  draft,
  alreadyDispensed,
  course,
  keepsRest,
  disabled,
  stockVersion,
  onControlledFlag,
  onChange,
}: {
  item: PrescriptionItem;
  draft: LineDraft;
  alreadyDispensed?: string;
  course?: string;
  /** "Hand out part now" is ticked: what is not handed out stays on the prescription. */
  keepsRest: boolean;
  disabled?: boolean;
  /** Changes with every supply, so the stock shown is the stock left. */
  stockVersion: number;
  onControlledFlag: (itemId: string, controlled: boolean) => void;
  onChange: (patch: Partial<LineDraft>) => void;
}) {
  const { locale, t } = useLocale();
  const [prescribedStock, setPrescribedStock] = useState<MedicineSearchResult | null>(null);
  const [stockLoading, setStockLoading] = useState(false);
  const [substitutes, setSubstitutes] = useState<MedicineSearchResult[]>([]);
  const handedOut = Number(draft.quantity);
  // After a first supply the server already holds the prescription open for the rest.
  const leftOver =
    course && handedOut > 0 && isZero(alreadyDispensed) ? Math.max(0, Number(course) - handedOut) : 0;

  useEffect(() => {
    if (!item.medicine_item_id) return;
    let cancelled = false;
    setStockLoading(true);
    searchMedicines(item.medicine_name)
      .then((response) => {
        if (!cancelled) {
          const found =
            response.items.find((candidate) => candidate.item_id === item.medicine_item_id) ?? null;
          setPrescribedStock(found);
          onControlledFlag(item.id, Boolean(found?.is_controlled_drug));
        }
      })
      .catch(() => {
        if (!cancelled) setPrescribedStock(null);
      })
      .finally(() => {
        if (!cancelled) setStockLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item.id, item.medicine_item_id, item.medicine_name, onControlledFlag, stockVersion]);

  useEffect(() => {
    const term = draft.substituteTerm.trim();
    if (!draft.substitute || term.length < 2) {
      setSubstitutes([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      searchMedicines(term)
        .then((response) => {
          if (!cancelled) {
            setSubstitutes(
              response.items.filter((candidate) => candidate.item_id !== item.medicine_item_id),
            );
          }
        })
        .catch(() => {
          if (!cancelled) setSubstitutes([]);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [draft.substitute, draft.substituteTerm, item.medicine_item_id]);

  return (
    <fieldset className="surface-card space-y-4 p-5 disabled:opacity-70" disabled={!item.medicine_item_id || disabled}>
      <legend className="px-1 font-medium">
        {item.medicine_name}
        {item.dosage ? ` · ${item.dosage}` : ""}
        {prescribedStock?.is_controlled_drug ? (
          <span className="ml-2 rounded-full bg-danger-muted px-2 py-0.5 text-xs font-semibold text-danger">
            {t("pharmacy.dispense.controlledBadge")}
          </span>
        ) : null}
        {alreadyDispensed && !isZero(alreadyDispensed) ? (
          <span className="ml-2 rounded-full bg-info-muted px-2 py-0.5 text-xs font-medium text-info">
            {t("pharmacy.dispense.alreadyDispensedBadge", { quantity: formatQuantity(alreadyDispensed) })}
          </span>
        ) : null}
      </legend>
      <p className="text-sm text-muted-foreground">
        {[
          item.frequency ? frequencyLabel(item.frequency) : null,
          item.duration_days ? t("pharmacy.dispense.daysUnit", { count: item.duration_days }) : null,
          item.route ? routeLabel(item.route) : null,
        ]
          .filter(Boolean)
          .join(" · ") || t("pharmacy.dispense.noDosingDetails")}
        {item.instructions ? ` — ${item.instructions}` : ""}
      </p>

      {!item.medicine_item_id && (
        <p role="alert" className="text-sm text-danger">
          {t("pharmacy.dispense.notLinked")}
        </p>
      )}

      <label className="block max-w-xs space-y-1 text-sm">
        <span className="text-muted-foreground">{t("pharmacy.dispense.quantityLabel")}</span>
        <input
          type="number"
          min="0"
          step="0.01"
          className="w-full rounded-md border border-border px-3 py-2"
          value={draft.quantity}
          onChange={(event) => onChange({ quantity: event.target.value })}
          placeholder={t("pharmacy.dispense.quantityPlaceholder")}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        {course ? `${t("pharmacy.dispense.courseHint", { quantity: formatQuantity(course) })} ` : ""}
        {t("pharmacy.dispense.quantityHint")}
      </p>
      {leftOver > 0 ? (
        <p className="rounded-md bg-warning-muted p-2 text-xs text-warning">
          {t(keepsRest ? "pharmacy.dispense.restStaysOpen" : "pharmacy.dispense.restIsClosed", {
            quantity: formatQuantity(leftOver),
          })}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-5 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.manualBatch}
            disabled={draft.substitute}
            onChange={(event) => onChange({ manualBatch: event.target.checked, batchId: "" })}
          />
          {t("pharmacy.dispense.pinBatch")}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.substitute}
            onChange={(event) =>
              onChange({
                substitute: event.target.checked,
                manualBatch: false,
                batchId: "",
                substituteItemId: "",
              })
            }
          />
          {t("pharmacy.dispense.requestSubstitute")}
        </label>
      </div>

      {!draft.substitute && (
        <div className="rounded-md border border-border p-3 text-sm">
          {stockLoading ? (
            <p className="text-muted-foreground">{t("pharmacy.dispense.checkingStock")}</p>
          ) : prescribedStock ? (
            <>
              <p>
                {t("pharmacy.dispense.liveStock")}{" "}
                <MedicineLabel
                  medicine={prescribedStock}
                  availableLabel={t("pharmacy.dispense.availableSuffix")}
                />
              </p>
              {draft.manualBatch ? (
                <label className="mt-3 block space-y-1">
                  <span className="text-muted-foreground">{t("pharmacy.dispense.batchFefo")}</span>
                  <select
                    className="w-full rounded-md border border-border px-3 py-2"
                    value={draft.batchId}
                    onChange={(event) => onChange({ batchId: event.target.value })}
                  >
                    <option value="">{t("pharmacy.dispense.selectBatch")}</option>
                    {prescribedStock.batches.map((batch) => (
                      <option key={batch.batch_id} value={batch.batch_id}>{t("pharmacy.ui.batchNumberExpExpiryDateQuantity", { batch_number: batch.batch_number, expiry_date: formatDate(batch.expiry_date, locale), quantity: formatQuantity(batch.quantity) })}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="mt-2 text-muted-foreground">{t("pharmacy.dispense.fefoHint")}</p>
              )}
            </>
          ) : (
            <p className="text-warning">{t("pharmacy.dispense.noStockFound")}</p>
          )}
        </div>
      )}

      {draft.substitute && (
        <div className="space-y-3 rounded-md border border-warning bg-warning-muted p-4 text-sm">
          <p className="font-medium">{t("pharmacy.dispense.substituteApproval")}</p>
          <label className="block space-y-1">
            <span>{t("pharmacy.dispense.searchSubstitute")}</span>
            <input
              className="w-full rounded-md border border-border bg-white px-3 py-2"
              value={draft.substituteTerm}
              onChange={(event) =>
                onChange({ substituteTerm: event.target.value, substituteItemId: "" })
              }
              placeholder={t("pharmacy.dispense.substituteMinChars")}
            />
          </label>
          {substitutes.length > 0 && (
            <label className="block space-y-1">
              <span>{t("pharmacy.dispense.substituteLabel")}</span>
              <select
                className="w-full rounded-md border border-border bg-white px-3 py-2"
                value={draft.substituteItemId}
                onChange={(event) => onChange({ substituteItemId: event.target.value })}
              >
                <option value="">{t("pharmacy.dispense.selectMedicine")}</option>
                {substitutes.map((medicine) => (
                  <option key={medicine.item_id} value={medicine.item_id}>
                    {medicineWithStrength(medicine.name, medicine.strength)} · {formatQuantity(medicine.total_available_quantity)}{" "}
                    {t("pharmacy.dispense.availableSuffix")}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block space-y-1">
            <span>{t("pharmacy.dispense.substituteReason")}</span>
            <textarea
              className="min-h-20 w-full rounded-md border border-border bg-white px-3 py-2"
              value={draft.substituteReason}
              onChange={(event) => onChange({ substituteReason: event.target.value })}
              placeholder={t("pharmacy.dispense.substituteReasonPlaceholder")}
            />
          </label>
        </div>
      )}

      <details className="text-sm">
        <summary className="cursor-pointer font-medium">
          {t("pharmacy.dispense.overrideSummary")}
        </summary>
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <label className="space-y-1">
            <span className="text-muted-foreground">{t("pharmacy.dispense.allergyOverride")}</span>
            <textarea
              className="min-h-20 w-full rounded-md border border-border px-3 py-2"
              value={draft.allergyOverrideReason}
              onChange={(event) => onChange({ allergyOverrideReason: event.target.value })}
            />
          </label>
          <label className="space-y-1">
            <span className="text-muted-foreground">
              {t("pharmacy.dispense.interactionOverride")}
            </span>
            <textarea
              className="min-h-20 w-full rounded-md border border-border px-3 py-2"
              value={draft.interactionOverrideReason}
              onChange={(event) => onChange({ interactionOverrideReason: event.target.value })}
            />
          </label>
          <label className="space-y-1">
            <span className="text-muted-foreground">{t("pharmacy.dispense.quantityOverride")}</span>
            <textarea
              className="min-h-20 w-full rounded-md border border-border px-3 py-2"
              maxLength={500}
              value={draft.quantityOverrideReason}
              onChange={(event) => onChange({ quantityOverrideReason: event.target.value })}
            />
          </label>
        </div>
      </details>
    </fieldset>
  );
}

/** Quantities are decimal strings on the wire; zero is checked as text. */
const isZero = (quantity: string | null | undefined) => !quantity || /^0+(\.0+)?$/.test(quantity.trim());

function ResultCard({ result }: { result: DispenseResult }) {
  const { t } = useLocale();
  // Green only when medicine actually left the counter: a dispense of 0 (no
  // stock) showed the same green "success" as a full one (QA 12 Oct 2026).
  const nothing = result.items.every((item) => isZero(item.quantity_dispensed));
  const tone = nothing
    ? { border: "border-danger", chip: "bg-danger-muted text-danger" }
    : result.status === "dispensed"
      ? { border: "border-success", chip: "bg-success-muted text-success" }
      : { border: "border-warning", chip: "bg-warning-muted text-warning" };
  return (
    <section className={`surface-card space-y-3 border ${tone.border} p-5`} aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-medium">{t("pharmacy.dispense.recordedTitle")}</h2>
        <span className={`rounded-full px-3 py-1 text-sm ${tone.chip}`}>
          {nothing ? t("pharmacy.ui.nothingDispensed") : t(dispenseStatusKey(result.status))}
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("pharmacy.dispense.versionAt", {
          version: result.version,
          datetime: formatDateTime(result.created_at),
        })}
      </p>
      <ul className="space-y-2 text-sm">
        {result.items.map((item) => (
          <li key={item.prescription_item_id} className="rounded-md border border-border p-3">
            {t("pharmacy.dispense.requestedDispensed", {
              requested: item.quantity_prescribed ? formatQuantity(item.quantity_prescribed) : "—",
              dispensed: formatQuantity(item.quantity_dispensed),
            })}
            {item.approval_status === "pending" ? (
              <strong className="ml-2 text-warning">
                {t("pharmacy.dispense.pendingDoctorApproval")}
              </strong>
            ) : null}
            {item.batches.length > 0 ? (
              <span className="mt-1 block text-muted-foreground">
                {item.batches
                  .map((batch) => `${batch.batch_number}: ${formatQuantity(batch.quantity_from_batch)}`)
                  .join(" · ")}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Dispense() {
  const { t } = useLocale();
  const prescriptionId = useSearchParams().get("prescription") ?? "";
  const [prescription, setPrescription] = useState<PrescriptionDetail | null>(null);
  const [history, setHistory] = useState<PrescriptionDispenseHistory | null>(null);
  const [controlledItems, setControlledItems] = useState<Record<string, boolean>>({});
  const [controlledVerified, setControlledVerified] = useState(false);
  // The stock lookup can miss a controlled drug, or a substitute can be one. The
  // server then refuses, and the witness fields must appear for it to be answered.
  const [controlledRefused, setControlledRefused] = useState(false);
  const [controlledWitness, setControlledWitness] = useState<ApproverCandidate | null>(null);
  const [drafts, setDrafts] = useState<Record<string, LineDraft>>({});
  const [allowPartial, setAllowPartial] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [result, setResult] = useState<DispenseResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleControlledFlag = useCallback((itemId: string, controlled: boolean) => {
    setControlledItems((prev) =>
      prev[itemId] === controlled ? prev : { ...prev, [itemId]: controlled },
    );
  }, []);

  useEffect(() => {
    setIdempotencyKey(newIdempotencyKey());
  }, []);

  const load = useCallback(async () => {
    if (!prescriptionId) return;
    setLoading(true);
    try {
      const [response, dispenseHistory] = await Promise.all([
        getPrescription(prescriptionId),
        getPrescriptionDispenses(prescriptionId).catch(() => null),
      ]);
      setPrescription(response);
      setHistory(dispenseHistory);
      setControlledItems({});
      setControlledVerified(false);
      setControlledWitness(null);
      setControlledRefused(false);
      setDrafts(Object.fromEntries(response.items.map((item) => [item.id, emptyLine()])));
      setResult(null);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("pharmacy.msg.couldNotLoadPrescription"));
    } finally {
      setLoading(false);
    }
  }, [prescriptionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const latestHistoryStatus = history?.dispenses[0]?.status ?? null;
  const allStopped = Boolean(prescription?.items.length) && prescription!.items.every(medicineEnded);
  const isPrescriptionClosed =
    allStopped ||
    latestHistoryStatus === "dispensed" ||
    latestHistoryStatus === "cancelled" ||
    result?.status === "dispensed";

  const selectedCount = useMemo(
    () => Object.values(drafts).filter((draft) => Number(draft.quantity) > 0).length,
    [drafts],
  );

  const hasSelectedControlled = useMemo(
    () =>
      controlledRefused ||
      Object.entries(drafts).some(
        ([id, draft]) => Number(draft.quantity) > 0 && Boolean(controlledItems[id]),
      ),
    [drafts, controlledItems, controlledRefused],
  );

  function updateDraft(itemId: string, patch: Partial<LineDraft>) {
    setDrafts((current) => ({
      ...current,
      [itemId]: { ...(current[itemId] ?? emptyLine()), ...patch },
    }));
  }

  async function submit() {
    if (!prescription || !idempotencyKey) return;
    const items: DispenseInput["items"] = [];
    for (const item of prescription.items) {
      const draft = drafts[item.id];
      if (!draft || Number(draft.quantity) <= 0) continue;
      if (draft.manualBatch && !draft.batchId) {
        setError(translate("pharmacy.msg.selectABatchForMedicineName", undefined, { medicine_name: item.medicine_name }));
        return;
      }
      if (draft.substitute && (!draft.substituteItemId || !draft.substituteReason.trim())) {
        setError(translate("pharmacy.msg.selectASubstituteAndEnterA", undefined, { medicine_name: item.medicine_name }));
        return;
      }
      items.push({
        prescription_item_id: item.id,
        quantity_dispensed: draft.quantity,
        ...(draft.manualBatch ? { batch_id: draft.batchId } : {}),
        ...(draft.substitute
          ? {
              substitute_item_id: draft.substituteItemId,
              substitute_reason: draft.substituteReason.trim(),
            }
          : {}),
        ...(draft.allergyOverrideReason.trim()
          ? { allergy_override_reason: draft.allergyOverrideReason.trim() }
          : {}),
        ...(draft.interactionOverrideReason.trim()
          ? { interaction_override_reason: draft.interactionOverrideReason.trim() }
          : {}),
        ...(draft.quantityOverrideReason.trim()
          ? { quantity_override_reason: draft.quantityOverrideReason.trim() }
          : {}),
      });
    }
    if (items.length === 0) {
      setError(translate("pharmacy.msg.enterAQuantityForAtLeast"));
      return;
    }

    if (hasSelectedControlled && !controlledVerified) {
      setError(t("pharmacy.dispense.controlledVerificationRequired"));
      return;
    }
    if (hasSelectedControlled && !controlledWitness) {
      setError(t("pharmacy.dispense.controlledWitnessRequired"));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const response = await createDispense(
        {
          prescription_id: prescription.id,
          items,
          allow_partial: allowPartial,
          ...(hasSelectedControlled
            ? {
                controlled_drug_verified: controlledVerified,
                controlled_drug_witness_id: controlledWitness?.id,
              }
            : {}),
        },
        idempotencyKey,
      );
      setResult(response);
      setDrafts(Object.fromEntries(prescription.items.map((item) => [item.id, emptyLine()])));
      setIdempotencyKey(newIdempotencyKey());
      // Each supply is witnessed on its own.
      setControlledVerified(false);
      setControlledWitness(null);
      setControlledRefused(false);
      getPrescriptionDispenses(prescription.id)
        .then(setHistory)
        .catch(() => {});
    } catch (reason) {
      const code = reason instanceof ApiError ? apiErrorCode(reason.payload) : undefined;
      if (code === "controlled_verification_required" || code === "controlled_witness_required") {
        setControlledRefused(true);
      }
      setError(reason instanceof ApiError ? reason.message : translate("pharmacy.msg.dispenseCouldNotBeRecorded"));
    } finally {
      setSubmitting(false);
    }
  }

  if (!prescriptionId) {
    return (
      <div className="space-y-8">
        <section className="surface-card p-6">
          <PageHeading titleKey="pharmacy.dispenseTitle" />
          <p className="mt-2 text-sm text-muted-foreground">
            {t("pharmacy.dispenseSelectPrescription")}
          </p>
          <Link href="/pharmacy/prescription-queue" className="mt-4 inline-block underline">
            {t("pharmacy.openPrescriptionQueue")}
          </Link>
        </section>
        <section className="space-y-4">
          <h2 className="text-lg font-medium">{t("pharmacy.expiryTracker")}</h2>
          <ExpiryTracker />
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeading titleKey="pharmacy.dispenseTitle" />
        <Link href="/pharmacy/prescription-queue" className="text-sm underline">
          {t("pharmacy.backToQueue")}
        </Link>
      </div>

      {error && (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      )}

      {prescription && (
        <>
          <section className="surface-card p-4 text-sm">
            {prescription.patient_name ? (
              <p>
                <span className="text-muted-foreground">{t("field.patient")}</span>{" "}
                <span className="font-semibold">{prescription.patient_name}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  {[
                    prescription.patient_uhid,
                    prescription.patient_age_years != null ? t("pharmacy.dispense.years", { count: prescription.patient_age_years }) : t("patient.ageUnknown"),
                    prescription.patient_sex ? sexLabel(t, prescription.patient_sex) : null,
                  ].filter(Boolean).join(" · ")}
                </span>
              </p>
            ) : (
              <p className="text-danger">{t("pharmacy.dispense.patientUnknown")}</p>
            )}
            <div className="mt-2"><PaediatricDoseNotice ageYears={prescription.patient_age_years} /></div>
            <div className="mt-3">
              <PatientAllergyBanner key={prescription.patient_id} patientId={prescription.patient_id} canRecord={false} />
            </div>
            {prescription.notes ? (
              <p className="mt-2">
                {t("pharmacy.dispense.notes")} {prescription.notes}
              </p>
            ) : null}
          </section>

          {history && history.dispenses.length > 0 ? (
            <section className="surface-card space-y-2 border border-info/30 bg-info-muted/30 p-4 text-sm">
              <p className="font-medium">
                {t("pharmacy.dispense.priorDispensesTitle", { count: history.dispenses.length })}
              </p>
              <ul className="space-y-1 text-xs text-muted-foreground">
                {history.dispenses.map((d) => (
                  <li key={d.dispense_id}>
                    {t("pharmacy.dispense.supplyNumber", { number: d.version })} · {t(dispenseStatusKey(d.status))} ·{" "}
                    {formatDateTime(d.created_at)}
                    {d.items
                      .filter((line) => line.approval_status === "rejected")
                      .map((line) => (
                        <span key={line.prescription_item_id} className="block text-danger">
                          {t("pharmacy.dispense.substituteRefused", {
                            medicine:
                              prescription.items.find((item) => item.id === line.prescription_item_id)?.medicine_name ?? "—",
                            reason: line.rejection_reason ?? "—",
                          })}
                        </span>
                      ))}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {isPrescriptionClosed ? (
            <p role="status" className="rounded-md border border-success/30 bg-success-muted/40 p-3 text-sm text-success">
              {t(allStopped ? "medicineStop.nothingLeft" : "pharmacy.dispense.alreadyClosedNotice")}
            </p>
          ) : null}

          <div className="space-y-4">
            {prescription.items.filter(medicineEnded).map((item) => (
              <div key={item.id} className="surface-card p-5 text-sm">
                <p className="font-medium text-muted-foreground line-through">
                  {item.medicine_name}
                  {item.dosage ? ` · ${item.dosage}` : ""}
                </p>
                <StoppedNote medicine={item} />
                <p className="mt-1 text-xs text-muted-foreground">{t("medicineStop.notHandedOut")}</p>
              </div>
            ))}
            {prescription.items.filter((item) => !medicineEnded(item)).map((item) => {
              const priorQty = history?.dispensed_by_item[item.id];
              const itemClosed =
                isPrescriptionClosed ||
                (Boolean(priorQty && !isZero(priorQty)) && latestHistoryStatus !== "partially_dispensed");
              return (
                <DispenseLine
                  key={item.id}
                  item={item}
                  draft={drafts[item.id] ?? emptyLine()}
                  alreadyDispensed={priorQty}
                  course={history?.course_by_item?.[item.id]}
                  keepsRest={allowPartial}
                  disabled={itemClosed}
                  stockVersion={result?.version ?? 0}
                  onControlledFlag={handleControlledFlag}
                  onChange={(patch) => updateDraft(item.id, patch)}
                />
              );
            })}
          </div>

          <section className="surface-card space-y-4 p-5">
            {hasSelectedControlled ? (
              <div className="space-y-3 rounded-md border border-danger/40 bg-danger-muted/30 p-4 text-sm">
                <label className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={controlledVerified}
                    onChange={(event) => setControlledVerified(event.target.checked)}
                  />
                  <span>
                    <strong>{t("pharmacy.dispense.controlledCheckLabel")}</strong>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      {t("pharmacy.dispense.controlledCheckHint")}
                    </span>
                  </span>
                </label>
                <WitnessPicker value={controlledWitness} onChange={setControlledWitness} />
              </div>
            ) : null}
            <label className="flex items-start gap-3 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={allowPartial}
                onChange={(event) => setAllowPartial(event.target.checked)}
              />
              <span>
                <strong>{t("pharmacy.dispense.allowPartial")}</strong>
                <span className="mt-1 block text-muted-foreground">
                  {t("pharmacy.dispense.allowPartialHint")}
                </span>
              </span>
            </label>
            <button
              type="button"
              onClick={() => void submit()}
              disabled={
                submitting ||
                selectedCount === 0 ||
                (hasSelectedControlled && !(controlledVerified && controlledWitness)) ||
                isPrescriptionClosed
              }
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {submitting
                ? t("pharmacy.recording")
                : selectedCount === 1
                  ? t("pharmacy.recordDispenseOne")
                  : t("pharmacy.recordDispenseMany", { count: selectedCount })}
            </button>
          </section>
        </>
      )}

      {result ? <ResultCard result={result} /> : null}
    </div>
  );
}

function DispenseLoadingFallback() {
  const { t } = useLocale();
  return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
}

export default function Page() {
  return (
    <ModuleCapabilityGate module="pharmacy">
      <Suspense fallback={<DispenseLoadingFallback />}>
        <Dispense />
      </Suspense>
    </ModuleCapabilityGate>
  );
}
