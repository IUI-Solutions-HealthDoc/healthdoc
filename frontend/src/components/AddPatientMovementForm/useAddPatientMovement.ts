"use client";

import { useState } from "react";

import { toast } from "@/components/ui/toast";
import { addPatientMovement as addPatientMovementRequest } from "@/features/nurse/api/nursing";
import { getUserFacingError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import type { AddPatientMovementSchema } from "./validation";

export function useAddPatientMovement() {
  const { t } = useLocale();
  const [isSubmitting, setIsSubmitting] = useState(false);

  const submitPatientMovement = async (data: AddPatientMovementSchema) => {
    setIsSubmitting(true);
    try {
      await addPatientMovementRequest(data);
      toast.success(t("ipd.toastTransferRecorded"));
      return true;
    } catch (err) {
      toast.error(getUserFacingError(err, t("ipd.errTransferFailed")));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  };

  return { submitPatientMovement, isSubmitting };
}