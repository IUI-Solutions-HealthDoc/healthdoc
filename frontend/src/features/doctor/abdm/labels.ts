import type { MessageKey } from "@/lib/i18n";

/** ABDM's own names for the record types, spaced out for reading. */
const HI_TYPE_LABELS: Record<string, string> = {
  OPConsultation: "OP Consultation",
  HealthDocumentRecord: "Health Document",
  DiagnosticReport: "Diagnostic Report",
  DischargeSummary: "Discharge Summary",
  ImmunizationRecord: "Immunization Record",
  WellnessRecord: "Wellness Record",
  Prescription: "Prescription",
  Invoice: "Invoice",
};

export function formatHiType(hiType: string): string {
  return HI_TYPE_LABELS[hiType] ?? hiType;
}

type Words = Record<string, MessageKey>;

/** What each stored status means to the doctor reading it. */
export const DELIVERY_LABELS: Words = {
  pending: "doctor.abdm.deliveryPending",
  leased: "doctor.abdm.deliverySending",
  done: "doctor.abdm.deliverySent",
  dead: "doctor.abdm.deliveryGivenUp",
  frozen: "doctor.abdm.deliveryOnHold",
};

export const TRANSFER_LABELS: Words = {
  requested: "doctor.abdm.transferRequested",
  acknowledged: "doctor.abdm.transferAcknowledged",
  received: "doctor.abdm.transferReceived",
  partial: "doctor.abdm.transferPartial",
  failed: "doctor.abdm.transferFailed",
  expired: "doctor.abdm.transferExpired",
};

export const RECORD_LABELS: Words = {
  stored: "doctor.abdm.recordStored",
  undecipherable: "doctor.abdm.recordUnreadable",
  rejected: "doctor.abdm.recordRejected",
};

export const LINK_LABELS: Words = {
  pending: "doctor.abdm.linkPending",
  confirmed: "doctor.abdm.linkConfirmed",
  failed: "doctor.abdm.linkFailed",
  expired: "doctor.abdm.linkExpired",
};

/** A status with no words of its own is shown as stored, never hidden. */
export function statusText(t: (key: MessageKey) => string, words: Words, status: string): string {
  const key = words[status];
  return key ? t(key) : status;
}

/** Document names carry their date as stored, "Prescription — 2026-12-24". */
export function readableDates(text: string, format: (date: string) => string): string {
  return text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, format);
}
