import type { MessageKey } from "@/lib/i18n";

const KEYS: Record<string, MessageKey> = {
  received: "pharmacy.dispenseStatus.received",
  in_progress: "pharmacy.dispenseStatus.in_progress",
  partially_dispensed: "pharmacy.dispenseStatus.partially_dispensed",
  dispensed: "pharmacy.dispenseStatus.dispensed",
  out_of_stock: "pharmacy.dispenseStatus.out_of_stock",
  substitute_suggested: "pharmacy.dispenseStatus.substitute_suggested",
  doctor_approval_required: "pharmacy.dispenseStatus.doctor_approval_required",
  returned: "pharmacy.dispenseStatus.returned",
  cancelled: "pharmacy.dispenseStatus.cancelled",
};

/** The dispense status in words; none yet means the medicine still waits at the counter. */
export function dispenseStatusKey(status: string | null | undefined): MessageKey {
  return (status && KEYS[status]) || "pharmacy.dispenseStatus.waiting";
}
