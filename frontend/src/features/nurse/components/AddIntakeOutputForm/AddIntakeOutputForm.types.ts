import type { AddIntakeOutputSchema } from "./validation";

export interface AddIntakeOutputFormProps {
  admissionId: string;

  /** Nothing can be recorded for a time before this. */
  admittedAt: string;

  isSubmitting?: boolean;

  onSubmit: (data: AddIntakeOutputSchema) => Promise<boolean> | boolean;
}