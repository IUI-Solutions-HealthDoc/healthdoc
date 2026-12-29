"use client";

import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import FormSection from "../forms/FormSection";
import SelectField from "../forms/SelectField";
import TextAreaField from "../forms/TextAreaField";
import FormActions from "../forms/FormActions";

import { AddPatientMovementFormProps } from "./AddPatientMovementForm.types";
import { DEFAULT_VALUES } from "./constants";
import {
  addPatientMovementSchema,
  AddPatientMovementSchema,
} from "./validation";
import { sortWardsByEligibility } from "@/features/ipd/wardEligibility";
import { useLocale } from "@/lib/i18n";

export default function AddPatientMovementForm({
  admissionId,
  patient = {},
  wards,
  beds,
  isSubmitting = false,
  onSubmit,
  onReset,
}: AddPatientMovementFormProps) {
  const { t, localizeField } = useLocale();
  const {
    register,
    handleSubmit,
    reset,
    setValue,
    control,
    formState: { errors },
  } = useForm<AddPatientMovementSchema>({
    resolver: zodResolver(addPatientMovementSchema),

    defaultValues: {
      ...DEFAULT_VALUES,
      admission_id: admissionId,
    },
  });

  const toWardId = useWatch({ control, name: "to_ward_id" });

  // Only vacant beds in the selected destination ward are selectable.
  const destinationBeds = beds.filter(
    (bed) => bed.ward_id === toWardId && bed.status === "vacant"
  );

  const handleReset = () => {
    reset({
      ...DEFAULT_VALUES,
      admission_id: admissionId,
    });
  };

  const submitHandler = async (data: AddPatientMovementSchema) => {
    const success = await onSubmit(data);

    if (success) {
      handleReset();
    }
  };

  return (
    <FormSection
      title={t("common.ui.inHospitalWardBedTransfer")}
      description={t("ipd.transferHint")}
    >
      <form onSubmit={handleSubmit(submitHandler)} className="space-y-6">
        <div className="grid gap-5 md:grid-cols-2">
          <SelectField
            label={t("common.ui.destinationWard")}
            placeholder={t("ipd.selectWardPlaceholder")}
            options={sortWardsByEligibility(wards, patient, t).map(({ ward, eligibility }) => ({
              label: `${localizeField(ward.name, ward.name_hi)}${eligibility.reason ? ` — ${eligibility.reason}` : ""}`,
              value: ward.id,
              disabled: !eligibility.eligible,
            }))}
            registration={register("to_ward_id", {
              onChange: () => setValue("to_bed_id", ""),
            })}
            error={errors.to_ward_id}
          />

          {!toWardId ? (
            <p className="self-end text-sm text-muted-foreground">{t("ipd.selectWardFirst")}</p>
          ) : destinationBeds.length === 0 ? (
            <p className="self-end text-sm text-muted-foreground">{t("common.ui.noVacantBedsInThisWard")}</p>
          ) : (
            <SelectField
              label={t("common.ui.destinationBed")}
              placeholder={t("ipd.msg.selectABed")}
              options={destinationBeds.map((bed) => ({
                label: bed.bed_number,
                value: bed.bed_id,
              }))}
              registration={register("to_bed_id")}
              error={errors.to_bed_id}
            />
          )}

        </div>

        <TextAreaField
          label={t("common.ui.reasonForMovement")}
          placeholder={t("common.ui.enterReasonForPatientTransfer")}
          rows={4}
          registration={register("reason")}
          error={errors.reason}
        />

        <FormActions
          isSubmitting={isSubmitting}
          submitLabel={t("common.ui.recordMovement")}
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
