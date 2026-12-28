import {
  FieldError,
  UseFormRegisterReturn,
} from "react-hook-form";

export interface SelectOption {
  label: string;
  value: string | number;
  disabled?: boolean;
}

export interface SelectFieldProps {
  label: string;

  options: SelectOption[];

  /** The empty choice, shown until something is picked. Needed whenever the
   * field starts empty: a select without one shows its first option as if it
   * had been chosen. */
  placeholder?: string;

  registration: UseFormRegisterReturn;

  error?: FieldError;

  /** Marks the label with * and tells screen readers. Validation stays in the schema. */
  required?: boolean;
}