import type { PatientAge } from "@/lib/vital-ranges";
import type { AddVitalsSchema } from "./validation";

export interface AddVitalsFormProps {
  patientId: string;
  admissionId?: string;
  encounterId?: string;
  /** Picks the usual ranges that readings are compared with. */
  age: PatientAge;
  isSubmitting?: boolean;
  onSubmit: (data: AddVitalsSchema) => Promise<boolean> | boolean;
}
