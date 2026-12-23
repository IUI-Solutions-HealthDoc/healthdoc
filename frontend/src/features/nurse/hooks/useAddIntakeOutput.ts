"use client";

import { useState } from "react";

import { toast } from "@/components/ui/toast";
import { addIntakeOutput } from "@/features/nurse/api/nursing";
import type { AddIntakeOutputSchema } from "@/features/nurse/components/AddIntakeOutputForm/validation";
import { getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

export function useAddIntakeOutput() {
  const { t } = useLocale();
  const [isSubmitting, setIsSubmitting] = useState(false);

  const submitIntakeOutput = async (
    data: AddIntakeOutputSchema
  ): Promise<boolean> => {
    setIsSubmitting(true);

    try {
      await addIntakeOutput(data);
      toast.success(t("nurse.toastIntakeOutputSaved"));
      return true;
    } catch (error) {
      toast.error(getUserFacingError(error, t("nurse.errIntakeOutputFailed")));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  };

  return { submitIntakeOutput, isSubmitting };
}