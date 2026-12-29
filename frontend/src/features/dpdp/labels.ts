import type { MessageKey } from "@/lib/i18n";
import type { GrievanceStatus, GrievanceType } from "./types";

export const GRIEVANCE_TYPE_KEYS: Record<GrievanceType, MessageKey> = {
  access: "dpdp.grievance.type.access",
  correction: "dpdp.grievance.type.correction",
  erasure: "dpdp.grievance.type.erasure",
  consent: "dpdp.grievance.type.consent",
  breach: "dpdp.grievance.type.breach",
  other: "dpdp.grievance.type.other",
};

export const GRIEVANCE_STATUS_KEYS: Record<GrievanceStatus, MessageKey> = {
  pending: "dpdp.grievance.status.pending",
  under_review: "dpdp.grievance.status.under_review",
  resolved: "dpdp.grievance.status.resolved",
  escalated_dpb: "dpdp.grievance.status.escalated_dpb",
  closed: "dpdp.grievance.status.closed",
};
