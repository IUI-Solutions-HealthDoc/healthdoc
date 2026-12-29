export const DEFAULT_VALUES = {
  admission_id: "",
  // Not "morning": a night nurse who missed the field filed a morning handover.
  shift: "",
  situation: "",
  background: "",
  assessment: "",
  recommendation: "",
  handed_over_to: "",
} as const;

export const SHIFTS = ["morning", "evening", "night"] as const;
