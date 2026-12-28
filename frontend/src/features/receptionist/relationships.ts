import type { MessageKey } from "@/lib/i18n";

/** How a guardian is related to the patient. The code is what the record stores. */
export const RELATIONSHIPS = ["father", "mother", "spouse", "guardian", "other"] as const;

const LABEL_KEYS: Record<string, MessageKey> = {
  father: "receptionist.ui.father",
  mother: "receptionist.ui.mother",
  spouse: "receptionist.ui.spouse",
  guardian: "receptionist.ui.guardian",
  other: "equipment.category.other",
};

/** Older records hold free text here; it is shown as it was written. */
export function relationshipLabel(t: (key: MessageKey) => string, value: string | null | undefined): string {
  if (!value) return t("receptionist.ui.guardian");
  const key = LABEL_KEYS[value.toLowerCase()];
  return key ? t(key) : value;
}
