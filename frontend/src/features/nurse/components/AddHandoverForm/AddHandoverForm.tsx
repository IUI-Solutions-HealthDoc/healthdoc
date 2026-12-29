"use client";

import { useEffect, useMemo } from "react";

import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import SelectField from "@/components/forms/SelectField";
import TextAreaField from "@/components/forms/TextAreaField";
import FormActions from "@/components/forms/FormActions";

import { AddHandoverFormProps } from "./AddHandoverForm.types";
import { DEFAULT_VALUES, SHIFTS } from "./constants";
import { addHandoverSchema, type AddHandoverInput, type AddHandoverSchema } from "./validation";
import { useLocale } from "@/lib/i18n";

export default function AddHandoverForm({
  admissionId,
  isSubmitting = false,
  recipientOptions,
  recipientsFailed = false,
  onRetryRecipients,
  onSubmit,
}: AddHandoverFormProps) {
  const { t } = useLocale();

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    formState: { errors },
  } = useForm<AddHandoverInput, unknown, AddHandoverSchema>({
    resolver: zodResolver(addHandoverSchema),
    defaultValues: {
      ...DEFAULT_VALUES,
      admission_id: admissionId,
    },
  });

  useEffect(() => {
    setValue("admission_id", admissionId);
  }, [admissionId, setValue]);

  const pickerOptions = useMemo(
    () => [{ value: "", label: t("nurse.handoverSelectNurse") }, ...(recipientOptions ?? [])],
    [recipientOptions, t],
  );

  const submitHandler = async (data: AddHandoverSchema) => {
    const success = await onSubmit?.(data);
    if (success) handleReset();
  };

  const handleReset = () => {
    reset({
      ...DEFAULT_VALUES,
      admission_id: admissionId,
    });
  };

  return (
    // No title of its own: it opens under the page's "Shift handover", and two
    // headings for one thing were reported (NUR-17).
    <section aria-label={t("nurse.ward.recordHandover")} className="surface-card p-6">
      <form onSubmit={handleSubmit(submitHandler)} className="space-y-6" noValidate>
        <div className="grid gap-5 md:grid-cols-2">
          <SelectField
            label={t("nurse.handoverShift")}
            required
            options={[
              { value: "", label: t("nurse.handoverSelectShift") },
              ...SHIFTS.map((shift) => ({ label: t(`hod.roster.shift.${shift}`), value: shift })),
            ]}
            registration={register("shift")}
            error={errors.shift}
          />

          <div className="space-y-2">
            <SelectField
              label={t("nurse.handoverHandedTo")}
              required
              options={pickerOptions}
              registration={register("handed_over_to")}
              error={errors.handed_over_to}
            />
            {/* Nobody to pick and "could not ask" are different facts, and the
                nurse needs a different person to fix each. The form used to
                answer both by asking for a database id. */}
            {recipientsFailed ? (
              <p role="alert" className="text-xs text-danger">
                {t("nurse.handoverNursesFailed")}{" "}
                {onRetryRecipients ? (
                  <button type="button" onClick={onRetryRecipients} className="underline">
                    {t("common.retry")}
                  </button>
                ) : null}
              </p>
            ) : recipientOptions?.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("nurse.handoverNoNurses")}</p>
            ) : null}
          </div>
        </div>

        <TextAreaField
          label={t("nurse.handoverSituation")}
          required
          placeholder={t("nurse.ui.currentSituationReasonForHandover")}
          rows={3}
          registration={register("situation")}
          error={errors.situation}
        />

        <TextAreaField
          label={t("nurse.handoverBackground")}
          required
          placeholder={t("nurse.ui.relevantPatientBackgroundHistory")}
          rows={3}
          registration={register("background")}
          error={errors.background}
        />

        <TextAreaField
          label={t("nurse.handoverAssessment")}
          required
          placeholder={t("nurse.ui.currentClinicalAssessment")}
          rows={3}
          registration={register("assessment")}
          error={errors.assessment}
        />

        <TextAreaField
          label={t("nurse.handoverRecommendation")}
          required
          placeholder={t("nurse.ui.recommendedNextStepsThingsToWatch")}
          rows={3}
          registration={register("recommendation")}
          error={errors.recommendation}
        />

        <FormActions
          isSubmitting={isSubmitting}
          submitLabel={t("nurse.completeHandover")}
          resetLabel={t("common.reset")}
          onReset={handleReset}
        />
      </form>
    </section>
  );
}
