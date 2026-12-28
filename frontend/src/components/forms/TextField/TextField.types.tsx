import {
  FieldError,
  UseFormRegisterReturn,
} from "react-hook-form";

export interface TextFieldProps {
  label: string;

  placeholder?: string;

  registration: UseFormRegisterReturn;

  error?: FieldError;

  /** Marks the label with * and tells screen readers. Validation stays in the schema. */
  required?: boolean;

  type?: "text" | "email" | "password";
}