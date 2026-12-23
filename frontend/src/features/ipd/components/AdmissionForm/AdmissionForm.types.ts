import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";
import type { Bed } from "@/components/BedGrid/BedGrid.types";
import type { AdmissionSubmitResult } from "@/features/ipd/hooks/useAddAdmission";
import type { AddAdmissionSchema } from "./validation";

export interface AdmissionFormProps {
  wards: Ward[];
  beds: Bed[];

  isSubmitting?: boolean;

  onSubmit: (data: AddAdmissionSchema) => Promise<boolean | AdmissionSubmitResult> | boolean | AdmissionSubmitResult;
  /** Preselect this To Admit queue entry (from its "Admit to Bed" button). */
  initialDispositionId?: string | null;
}