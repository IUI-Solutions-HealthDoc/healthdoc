import type { useLocale } from "@/lib/i18n";

/** The short name of a visit's kind, for lists. The long ones with an explanation are visitType.*. */
export function visitTypeShort(type: string | null | undefined, t: ReturnType<typeof useLocale>["t"]): string {
  switch (type?.toLowerCase()) {
    case undefined:
    case "":
      return "—";
    case "opd":
      return t("doctorView.opd");
    case "ipd":
      return t("doctorView.ipd");
    case "emergency":
      return t("monitor.rec.visitTypeEmergency");
    case "day_care":
      return t("monitor.rec.visitTypeDayCare");
    case "teleconsult":
      return t("monitor.rec.visitTypeTeleconsult");
    case "direct_service":
      return t("monitor.rec.visitTypeDirect");
    default:
      return type!.replaceAll("_", " ");
  }
}
