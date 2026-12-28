import type { AddHandoverSchema } from "./validation";
import type { HandoverRecipientOption } from "@/features/nurse/types";

export interface AddHandoverFormProps {
  admissionId: string;
  isSubmitting?: boolean;
  /** Nurses at this facility who can take over. `null` while they load. */
  recipientOptions: HandoverRecipientOption[] | null;
  /** The list could not be read. Not the same as there being no other nurse. */
  recipientsFailed?: boolean;
  onRetryRecipients?: () => void;
  onSubmit?: (data: AddHandoverSchema) => Promise<boolean> | boolean;
}
