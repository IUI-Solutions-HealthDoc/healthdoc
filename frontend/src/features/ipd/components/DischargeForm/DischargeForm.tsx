"use client";

import { useState } from "react";

import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import FormSection from "@/components/forms/FormSection";
import SelectField from "@/components/forms/SelectField";
import DateTimeField from "@/components/forms/DateTimeField";
import TextAreaField from "@/components/forms/TextAreaField";
import FormActions from "@/components/forms/FormActions";
import TextField from "@/components/forms/TextField";

import { DischargeFormProps } from "./DischargeForm.types";
import { DEFAULT_VALUES, DISCHARGE_TYPE_LABELS } from "./constants";
import {
  addDischargeSchema,
  AddDischargeSchema,
  DISCHARGE_TYPES,
  DischargeType,
} from "./validation";
import { getDischargeCheck, type DischargeCheck } from "@/features/ipd/api/ipd";
import { formatDateTime } from "@/lib/api";
import { localDateTimeNow } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";

const BILL_KEYS: Record<DischargeCheck["bill_status"], MessageKey> = {
  none: "ipd.dischargeCheck.billNone",
  not_issued: "ipd.dischargeCheck.billNotIssued",
  unpaid: "ipd.dischargeCheck.billUnpaid",
  settled: "ipd.dischargeCheck.billSettled",
};

export default function DischargeForm({
  admissionId,
  isSubmitting = false,
  onSubmit,
  onReset,
}: DischargeFormProps) {
  const { t } = useLocale();
  const [showPreview, setShowPreview] = useState(false);
  // The server's refusal, shown in the form. Discharge used to fail with no
  // message at all (QA 16 Oct 2026).
  const [serverError, setServerError] = useState<{ code?: string; message: string } | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  // What is still open, shown before the discharge instead of after a refusal.
  // Without it (the request failed) the server still refuses and asks.
  const [check, setCheck] = useState<DischargeCheck | null>(null);
  const loadCheck = () => getDischargeCheck(admissionId).then(setCheck, () => setCheck(null));

  const {
    register,
    handleSubmit,
    reset,
    control,
    formState: { errors },
  } = useForm<AddDischargeSchema>({
    resolver: zodResolver(addDischargeSchema),
    defaultValues: { ...DEFAULT_VALUES, admission_id: admissionId, discharged_at: localDateTimeNow() },
  });
  const dischargedAt = useWatch({ control, name: "discharged_at" });

  const dischargeType = useWatch({ control, name: "discharge_type" }) as DischargeType;
  // Per ADR 0002: billing settlement is a warning, never a hard block —
  // emergency/DAMA/deceased discharges must not be blocked by settlement checks.
  const isEmergencyType =
    dischargeType === "dama" || dischargeType === "deceased";

  const planned = dischargeType === "discharged" || dischargeType === "transferred";
  const noDecision = Boolean(planned && check?.doctor_decision_required && !check.doctor_decision);
  const openItems = dischargeType === "discharged" ? check?.open_checklist_items ?? [] : [];
  const refusedForOpenPoints =
    serverError?.code === "checklist_incomplete" || serverError?.code === "doctor_decision_missing";
  const mustConfirm = noDecision || openItems.length > 0 || refusedForOpenPoints;
  // Only what the form shows is confirmed. A decision withdrawn in the meantime
  // is refused by the server and then listed.
  const nothingListed = check === null && refusedForOpenPoints;

  const handleReset = () => {
    reset({ ...DEFAULT_VALUES, admission_id: admissionId, discharged_at: localDateTimeNow() });
    setShowPreview(false);
    setCheck(null);
    setServerError(null);
    setAcknowledged(false);
  };

  const submitHandler = async (data: AddDischargeSchema) => {
    if (!showPreview) {
      // Read now, not when the form opened: the doctor may have decided since.
      await loadCheck();
      setShowPreview(true);
      return;
    }

    if (mustConfirm && !acknowledged) {
      setServerError((current) => refusedForOpenPoints ? current : { code: "confirm", message: t("ipd.dischargeCheck.confirmFirst") });
      return;
    }
    const outcome = await onSubmit({
      ...data,
      acknowledge_incomplete_checklist: openItems.length > 0 || nothingListed ? acknowledged : undefined,
      acknowledge_no_doctor_decision: noDecision || nothingListed ? acknowledged : undefined,
    });
    if (outcome.ok) {
      handleReset();
      return;
    }
    await loadCheck();
    setServerError({ code: outcome.code, message: outcome.message });
    setAcknowledged(false);
  };

  return (
    <FormSection title={t("ipd.dischargeFormTitle")} description={t("ipd.dischargeFormDescription")}>
      <form onSubmit={handleSubmit(submitHandler)} noValidate className="space-y-6">
        <SelectField
          label={t("ipd.dischargeType")}
          options={DISCHARGE_TYPES.map((type) => ({
            label: DISCHARGE_TYPE_LABELS[type],
            value: type,
          }))}
          registration={register("discharge_type")}
          error={errors.discharge_type}
        />

        {isEmergencyType && (
          <div className="rounded-lg border border-warning bg-warning-muted px-4 py-3 text-sm text-warning">
            {t("ipd.dischargeEmergencyWarning")}
          </div>
        )}

     {dischargeType === "transferred" && (
  <>
    <div className="rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
      {t("ipd.dischargeTransferHint")}
    </div>

    <TextField
      label={t("ipd.destinationFacilityName")}
      placeholder={t("ipd.destinationFacilityPlaceholder")}
      registration={register("destination_facility_name")}
      error={errors.destination_facility_name}
    />
  </>
)}

        <DateTimeField
          label={t("ipd.dischargedAt")}
          registration={register("discharged_at")}
          error={errors.discharged_at}
        />

        <TextAreaField
          label={t("ipd.dischargeSummary")}
          placeholder={t("ipd.dischargeSummaryPlaceholder")}
          rows={4}
          registration={register("discharge_summary")}
          error={errors.discharge_summary}
        />

        <div className="space-y-2">
          <label htmlFor="field-follow_up_date" className="text-sm font-medium">
            {t("ipd.followUpDateOptional")}
          </label>
          <input
            id="field-follow_up_date"
            type="date"
            min={dischargedAt ? dischargedAt.slice(0, 10) : undefined}
            aria-invalid={errors.follow_up_date ? true : undefined}
            className="w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm"
            {...register("follow_up_date")}
          />
          {errors.follow_up_date && <p className="text-xs text-danger">{errors.follow_up_date.message}</p>}
        </div>

        {showPreview && (
          <div className="surface-muted space-y-2 p-4 text-sm">
            <h3 className="font-semibold">{t("ipd.dischargeCheck.heading")}</h3>
            <ul className="space-y-1">
              {check && planned && check.doctor_decision_required ? (
                <li className={noDecision ? "text-danger" : undefined}>
                  {check.doctor_decision
                    ? t("ipd.dischargeCheck.decidedBy", {
                        name: check.doctor_decision.doctor_name ?? "—",
                        date: formatDateTime(check.doctor_decision.decided_at),
                      })
                    : t("ipd.dischargeCheck.noDecision")}
                </li>
              ) : null}
              {openItems.length > 0 ? (
                <li className="text-danger">
                  {t("ipd.dischargeCheck.openItems", { count: openItems.length, items: openItems.join("; ") })}
                </li>
              ) : null}
              {check ? (
                <li className={check.bill_status === "settled" || check.bill_status === "none" ? undefined : "text-warning"}>
                  {t(BILL_KEYS[check.bill_status])}
                </li>
              ) : null}
              <li className="text-muted-foreground">{t("ipd.dischargeCheck.whatHappens")}</li>
            </ul>
            {mustConfirm ? (
              <label className="flex items-start gap-2 pt-1">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={acknowledged}
                  onChange={(e) => {
                    setAcknowledged(e.target.checked);
                    setServerError((current) => (current?.code === "confirm" ? null : current));
                  }}
                />
                <span>{t("ipd.dischargeWithOpenChecklist")}</span>
              </label>
            ) : null}
          </div>
        )}

        {serverError && (
          <div role="alert" className="space-y-2 rounded-lg border border-danger/40 bg-danger/5 px-4 py-3 text-sm text-danger">
            <p>{serverError.message}</p>
          </div>
        )}

        <FormActions
          isSubmitting={isSubmitting}
          submitLabel={showPreview ? t("ipd.confirmDischarge") : t("ipd.previewDischarge")}
          resetLabel={t("common.reset")}
          onReset={() => {
            handleReset();
            onReset?.();
          }}
        />
      </form>
    </FormSection>
  );
}
