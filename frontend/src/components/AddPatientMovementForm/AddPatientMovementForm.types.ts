import type { PatientDemographics } from "@/features/ipd/wardEligibility";
import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";
import type { Bed } from "@/components/BedGrid/BedGrid.types";
import type { AddPatientMovementSchema } from "./validation";

export interface AddPatientMovementFormProps {
  admissionId: string;
  /** Wards that don't take this patient are named, with the reason, and can't be chosen. */
  patient?: PatientDemographics;
  wards: Ward[];
  beds: Bed[];

  isSubmitting?: boolean;

  onSubmit: (data: AddPatientMovementSchema) => Promise<boolean> | boolean;
  /** After the form clears itself: the page lets go of the chosen patient too. */
  onReset?: () => void;
}
