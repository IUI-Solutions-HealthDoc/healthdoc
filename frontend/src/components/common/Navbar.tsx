import { useEffect, useState } from "react";
import { Menu, LogOut, User, Languages, AlertTriangle, FlaskConical, KeyRound } from "lucide-react";
import { changePasswordWithKeycloak, isKeycloakConfigured } from "@/lib/auth/keycloak";
import { useAuth } from "@/providers/auth-provider";
import { workspaceRoles } from "@/lib/auth";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useDeskCounter } from "@/features/receptionist/useDeskCounter";
import { HealthDocBrand } from "./HealthDocBrand";
import { listCriticalAlerts } from "@/features/lab/api";
import { CriticalAlertsModal } from "@/features/lab/components/CriticalAlertsModal";
import type { Role } from "@/config/roles";
import { useServerReachable } from "@/lib/useServerReachable";

const ROLE_KEYS: Partial<Record<Role, MessageKey>> = {
  receptionist: "role.receptionist",
  doctor: "role.doctor",
  nurse: "role.nurse",
  lab_tech: "role.lab_tech",
  radiology_tech: "role.radiology_tech",
  pharmacist: "role.pharmacist",
  emergency: "role.emergency",
  supervisor: "role.supervisor",
  billing: "role.billing",
  admin: "role.admin",
  hod: "role.hod",
  auditor: "role.auditor",
  patient: "role.patient",
  superadmin: "role.superadmin",
  monitor: "role.monitor",
};

interface NavbarProps {
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
}

export default function Navbar({ open, setOpen }: NavbarProps) {
  const { user, logout } = useAuth();
  const { locale, setLocale, t } = useLocale();
  const { counter, setDeskCounter, availableCounters } = useDeskCounter();
  const [unackAlertCount, setUnackAlertCount] = useState(0);
  const [alertModalOpen, setAlertModalOpen] = useState(false);
  const reachable = useServerReachable();

  const heldRoles = workspaceRoles(user);
  const canSeeAlerts = heldRoles.some(
    (r) => r === "doctor" || r === "nurse" || r === "lab_tech" || r === "admin",
  );

  const refreshAlertCount = async () => {
    if (!canSeeAlerts) return;
    try {
      const res = await listCriticalAlerts("unacknowledged");
      setUnackAlertCount(res.total);
    } catch {
      // Non-intrusive
    }
  };

  useEffect(() => {
    if (canSeeAlerts) {
      void refreshAlertCount();
      const interval = setInterval(() => {
        void refreshAlertCount();
      }, 20000);
      return () => clearInterval(interval);
    }
  }, [canSeeAlerts]);

  const roleLabel = user?.role && ROLE_KEYS[user.role]
    ? t(ROLE_KEYS[user.role]!)
    : t("common.unassigned");
  const onlineLabel =
    user?.role === "monitor"
      ? t("common.monitorOnline")
      : user?.role === "superadmin"
        ? t("common.platformOnline")
        : t("common.online");
  const statusLabel = reachable ? onlineLabel : t("common.offline");

  return (
    <header
      className="fixed top-0 left-0 right-0 z-50 flex h-16 items-center justify-between border-b border-border/80 bg-card/95 pl-0 pr-4 sm:pr-6 backdrop-blur-md transition-all"
      style={{
        boxShadow: "0 1px 3px rgba(0, 31, 84, 0.05), 0 1px 2px rgba(0, 0, 0, 0.03)",
      }}
    >
      <div className="flex h-full items-center min-w-0">
        <div
          className={`flex h-full items-center gap-2 sm:gap-4 px-4 sm:px-6 shrink-0 transition-[width] duration-300 ${
            open
              ? "lg:w-[260px] lg:border-r lg:border-border/80"
              : "lg:w-auto lg:border-r-0"
          }`}
        >
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            className="shrink-0 rounded-lg p-2 text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20"
            aria-label={t("nav.toggleMenu")}
            aria-controls="workspace-sidebar"
            aria-expanded={open}
          >
            <Menu size={20} />
          </button>

          <HealthDocBrand
            size={38}
            preload
            subtitle={t("common.ui.hims")}
            nameClassName="text-base sm:text-lg font-bold tracking-tight text-[#001F54] dark:text-blue-200"
            className="text-[#001F54] shrink-0"
          />

          <div className="flex items-center gap-1.5 lg:hidden" title={statusLabel}>
            <div className={`flex h-2 w-2 rounded-full ${reachable ? "bg-emerald-500 animate-pulse" : "bg-red-600"}`} />
          </div>
        </div>

        <div className="hidden items-center gap-2 pl-4 sm:pl-6 lg:flex shrink-0">
          <div className={`flex h-2 w-2 rounded-full ${reachable ? "bg-emerald-500 animate-pulse" : "bg-red-600"}`} />
          <span
            role="status"
            className={`text-xs font-semibold uppercase tracking-wider whitespace-nowrap ${reachable ? "text-foreground/75" : "text-red-700"}`}
          >
            {statusLabel}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        {heldRoles.includes("receptionist") && (
          <div className="hidden sm:flex items-center gap-2 rounded-full border border-border/80 bg-muted/40 px-3 py-1 text-xs shrink-0">
            <span className="font-medium text-muted-foreground hidden lg:inline">{t("counter.label")}:</span>
            <select
              value={counter}
              onChange={(e) => setDeskCounter(e.target.value)}
              className="bg-transparent font-semibold text-foreground focus:outline-none cursor-pointer"
              aria-label={t("nav.selectCounter")}
            >
              {availableCounters.map((c) => (
                <option key={c} value={c} className="bg-card text-foreground">
                  {c}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex items-center gap-1 rounded-full border border-border/80 bg-muted/40 p-1 text-xs shrink-0">
          <Languages size={14} className="ml-1 text-muted-foreground hidden xs:block" />
          <button
            type="button"
            onClick={() => setLocale("en")}
            className={`rounded-full px-2 py-0.5 font-medium transition-colors ${
              locale === "en"
                ? "bg-primary text-white shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            aria-label={t("nav.switchToEnglish")}
          >{t("common.ui.english")}</button>
          <button
            type="button"
            onClick={() => setLocale("hi")}
            className={`rounded-full px-2 py-0.5 font-medium transition-colors ${
              locale === "hi"
                ? "bg-primary text-white shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            aria-label={t("nav.switchToHindi")}
          >
            हिंदी
          </button>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 rounded-full border border-border/80 bg-muted/40 py-1 pl-1.5 pr-2 sm:pr-3 transition-colors hover:bg-muted/70 shrink-0">
          <div
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#001F54] text-white shadow-sm shrink-0"
          >
            <User size={15} />
          </div>
          <div className="text-left hidden md:block max-w-[130px]">
            <p className="text-xs font-semibold leading-tight text-foreground truncate">
              {user?.name || roleLabel}
            </p>
            <p className="text-[10px] font-medium leading-tight text-foreground/70 truncate">
              {roleLabel}
            </p>
          </div>
        </div>

        {canSeeAlerts && (
          <button
            type="button"
            onClick={() => setAlertModalOpen(true)}
            className={`flex items-center gap-1.5 rounded-full px-2.5 sm:px-3 py-1 text-xs font-semibold transition-all shrink-0 ${
              unackAlertCount > 0
                ? "border border-red-300 bg-red-500/10 text-red-600 hover:bg-red-500/20 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300 animate-pulse"
                : "border border-border/80 bg-muted/40 text-muted-foreground hover:text-foreground"
            }`}
            title={t("nav.criticalAlertsTitle")}
            aria-label={t("nav.criticalAlertsTitle")}
          >
            {/* A warning triangle with nothing to warn about taught people to
                ignore it (QA 17 Oct 2026); it appears only with open alerts. */}
            {unackAlertCount > 0 ? (
              <AlertTriangle size={14} className="text-red-600 dark:text-red-400" />
            ) : (
              <FlaskConical size={14} className="text-muted-foreground" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
              {unackAlertCount > 0
                ? t(unackAlertCount > 1 ? "nav.panicAlerts_plural" : "nav.panicAlerts", {
                    count: unackAlertCount,
                  })
                : t("nav.labAlerts")}
            </span>
          </button>
        )}

        {/* Staff were handed temporary passwords with no way to change them
            (QA Dec 2026). Keycloak's own page takes the new password. */}
        {isKeycloakConfigured() ? (
          <button
            type="button"
            onClick={() => void changePasswordWithKeycloak()}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border/80 text-muted-foreground transition-all hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary/30"
            aria-label={t("nav.changePassword")}
            title={t("nav.changePassword")}
          >
            <KeyRound size={16} />
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => void logout()}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border/80 text-muted-foreground transition-all hover:border-red-200 hover:bg-red-50 hover:text-red-600 focus:outline-none focus:ring-2 focus:ring-red-200 dark:hover:bg-red-950/30"
          aria-label={t("nav.logout")}
          title={t("nav.logout")}
        >
          <LogOut size={16} />
        </button>
      </div>

      <CriticalAlertsModal
        isOpen={alertModalOpen}
        onClose={() => setAlertModalOpen(false)}
        onAlertAcknowledged={() => void refreshAlertCount()}
      />
    </header>
  );
}
