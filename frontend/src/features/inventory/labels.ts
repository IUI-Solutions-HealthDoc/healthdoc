import type { MessageKey } from "@/lib/i18n";

import type { StockLocationType } from "./types";

export const STORE_TYPES: StockLocationType[] = [
  "central",
  "pharmacy",
  "ward",
  "lab",
  "radiology",
  "emergency",
  "ot",
];

/** The kind of store in words. A kind this version does not know is shown as it was stored. */
export function storeTypeLabel(type: string, t: (key: MessageKey) => string): string {
  return STORE_TYPES.includes(type as StockLocationType)
    ? t(`inventory.store.type.${type}` as MessageKey)
    : type;
}
