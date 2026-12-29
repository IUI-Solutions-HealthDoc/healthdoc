import {
  FieldError,
  UseFormRegisterReturn,
} from "react-hook-form";

export interface DateTimeFieldProps {
  label: string;

  registration: UseFormRegisterReturn;

  /** The earliest time the picker offers, as "YYYY-MM-DDTHH:MM". */
  min?: string;

  error?: FieldError;

  /** Marks the label with * and tells screen readers. Validation stays in the schema. */
  required?: boolean;

  max?: string;
}