import { DateTimeFieldProps } from "./DateTimeField.types";

export default function DateTimeField({
  label,
  registration,
  error,
  required = false,
  min,
  max,
}: DateTimeFieldProps) {

  const fieldId = `field-${registration.name}`;
  const errorId = `${fieldId}-error`;

  return (
    <div className="space-y-2">
      <label htmlFor={fieldId} className="text-sm font-medium">
        {label}
        {required ? <span aria-hidden="true" className="text-danger"> *</span> : null}
      </label>

      <input
        id={fieldId}
        type="datetime-local"
        min={min}
        max={max}
        aria-required={required || undefined}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        className="
          w-full
          rounded-lg
          border
          border-border
          bg-background
          px-3
          py-2.5
          text-sm
          outline-none
          focus:border-primary
        "
        {...registration}
      />

      {error && (
        <p id={errorId} className="text-xs text-danger">
          {error.message}
        </p>
      )}
    </div>
  );
}
