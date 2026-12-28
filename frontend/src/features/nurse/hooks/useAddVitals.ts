"use client";

import { useState } from "react";

import { toast } from "@/components/ui/toast";
import { addVitals } from "@/features/nurse/api/nursing";
import type { AddVitalsSchema } from "@/features/nurse/components/AddVitalsForm/validation";
import { getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

export function useAddVitals() {
  const { t } = useLocale();
  const [isSubmitting, setIsSubmitting] = useState(false);

  const submitVitals = async (data: AddVitalsSchema): Promise<boolean> => {
    try {
      setIsSubmitting(true);

      await addVitals(data);
      toast.success(t("nurse.toastVitalsSaved"));

      return true;
    } catch (error) {
      // Said, never swallowed: the form used to stay open with no reason.
      toast.error(getUserFacingError(error, t("nurse.errVitalsFailed")));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  };

  return {
    submitVitals,
    isSubmitting,
  };
}
