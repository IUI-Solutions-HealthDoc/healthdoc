import { useEffect, useState } from "react";
import Link from "next/link";
import { Menu, LogOut, User, Languages, FlaskConical, KeyRound } from "lucide-react";
import { changePasswordWithKeycloak, isKeycloakConfigured } from "@/lib/auth/keycloak";
import { getMe, type CurrentUser } from "@/features/session/api";
import { useAuth } from "@/providers/auth-provider";
import { workspaceRoles } from "@/lib/auth";
import { roleLabel as labelForRole } from "@/lib/auth/role-labels";
import { useLocale } from "@/lib/i18n";
import { officeName } from "@/lib/places";
import { deskCounterLabel, useDeskCounter } from "@/features/receptionist/useDeskCounter";
import { HealthDocBrand } from "./HealthDocBrand";
import { listCriticalAlerts } from "@/features/lab/api";
import { CriticalAlertsModal } from "@/features/lab/components/CriticalAlertsModal";
import { useServerReachable } from "@/lib/useServerReachable";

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
  const [me, setMe] = useState<CurrentUser | null>(null);
  const reachable = useServerReachable();

  const heldRoles = workspaceRoles(user);
  const isFacilityStaff =
    Boolean(user) &&
    !["superadmin", "monitor", "patient"].includes(user?.role ?? "");

  useEffect(() => {
    if (!isFacilityStaff) {
      setMe(null);
      return;
    }
    let active = true;
    const loadMe = () => {
      getMe()
        .then((data) => {
          if (active) setMe(data);
        })
        .catch(() => {
          // Non-intrusive: falls back to JWT display name
        });
    };
    loadMe();
    window.addEventListener("healthdoc:me-updated", loadMe);
    return () => {
      active = false;
      window.removeEventListener("healthdoc:me-updated", loadMe);
    };
  }, [isFacilityStaff]);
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
    if (!canSeeAlerts) return;
    let active = true;
    const load = async () => {
      try {
        const res = await listCriticalAlerts("unacknowledged");
        if (active) setUnackAlertCount(res.total);
      } catch {
        // Non-intrusive
      }
    };
    void load();
    const interval = setInterval(() => {
      void load();
    }, 20000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [canSeeAlerts]);

  const roleLabel = user?.role ? labelForRole(t, user.role) : t("common.unassigned");
  const onlineLabel =
    user?.role === "monitor"
      ? t("common.monitorOnline")
      : user?.role === "superadmin"
        ? t("common.platformOnline")
        : t("common.online");
  const statusLabel = reachable ? onlineLabel : t("common.offline");
  const alertsTooltip =
    unackAlertCount > 0
      ? `${t("nav.criticalAlertsTitle")} (${t(
          unackAlertCount > 1 ? "nav.panicAlerts_plural" : "nav.panicAlerts",
          { count: unackAlertCount },
        )})`
      : t("nav.criticalAlertsTitle");

  return (
    <header
      className="print:hidden fixed top-0 left-0 right-0 z-50 flex h-16 items-center justify-between gap-2 border-b border-border/80 bg-card/95 pl-0 pr-2 sm:pr-6 backdrop-blur-md transition-all"
      style={{
        boxShadow: "0 1px 3px rgba(0, 31, 84, 0.05), 0 1px 2px rgba(0, 0, 0, 0.03)",
      }}
    >
      <div className="flex h-full min-w-0 items-center">
        <div
          className={`flex h-full shrink-0 items-center gap-2 sm:gap-4 px-2 sm:px-6 transition-[width] duration-300 ${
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
            // A phone has no room for the wordmark beside the controls; the
            // drawer carries it, and the mark alone still says whose app it is.
            textClassName="max-sm:sr-only"
            className="shrink-0 text-[#001F54]"
          />

          <div className="flex items-center gap-1.5 lg:hidden" title={statusLabel}>
            <div
              className={`flex h-2 w-2 rounded-full ${
                reachable ? "bg-emerald-500 animate-pulse" : "bg-red-600"
              }`}
            />
          </div>
        </div>

        <div className="hidden min-w-0 items-center gap-2 pl-4 sm:pl-6 lg:flex">
          <div
            className={`flex h-2 w-2 shrink-0 rounded-full ${
              reachable ? "bg-emerald-500 animate-pulse" : "bg-red-600"
            }`}
          />
          <span
            role="status"
            className={`truncate text-xs font-semibold uppercase tracking-wider whitespace-nowrap ${
              reachable ? "text-foreground/75" : "text-red-700"
            }`}
          >
            {statusLabel}
          </span>
        </div>
      </div>

      {/* Right controls: uniform 36px (h-9) height and grouped order */}
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2 xl:gap-2.5">
        {heldRoles.includes("receptionist") && (
          <div className="hidden sm:flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-border/80 bg-muted/40 pl-3 pr-1 text-xs whitespace-nowrap">
            <span className="hidden lg:inline font-medium text-muted-foreground">
              {t("counter.label")}:
            </span>
            <select
              value={counter}
              onChange={(e) => setDeskCounter(e.target.value)}
              className="h-full cursor-pointer bg-transparent pr-8 font-semibold text-foreground focus:outline-none"
              id="desk-counter"
              name="desk_counter"
              aria-label={t("nav.selectCounter")}
            >
              {availableCounters.map((c) => (
                <option key={c} value={c} className="bg-card text-foreground">
                  {deskCounterLabel(t, c)}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Below sm: one button that names the language it switches to. */}
        <button
          type="button"
          onClick={() => setLocale(locale === "en" ? "hi" : "en")}
          className="flex h-9 min-w-9 shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted/40 px-2 text-xs font-semibold text-foreground sm:hidden"
          aria-label={locale === "en" ? t("nav.switchToHindi") : t("nav.switchToEnglish")}
        >
          {locale === "en" ? "हिं" : "EN"}
        </button>
        <div className="hidden sm:flex h-9 shrink-0 items-center gap-1 rounded-full border border-border/80 bg-muted/40 px-1 text-xs whitespace-nowrap">
          <Languages size={14} className="ml-1.5 hidden text-muted-foreground xs:block shrink-0" />
          <button
            type="button"
            onClick={() => setLocale("en")}
            className={`inline-flex h-7 shrink-0 items-center rounded-full px-2.5 font-medium whitespace-nowrap transition-colors ${
              locale === "en"
                ? "bg-primary text-white shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            aria-label={t("nav.switchToEnglish")}
          >
            {t("common.ui.english")}
          </button>
          <button
            type="button"
            onClick={() => setLocale("hi")}
            className={`inline-flex h-7 shrink-0 items-center rounded-full px-2.5 font-medium whitespace-nowrap transition-colors ${
              locale === "hi"
                ? "bg-primary text-white shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
            aria-label={t("nav.switchToHindi")}
          >
            हिंदी
          </button>
        </div>

        {canSeeAlerts && (
          <button
            type="button"
            onClick={() => setAlertModalOpen(true)}
            className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full border transition-all focus:outline-none focus:ring-2 focus:ring-primary/30 ${
              unackAlertCount > 0
                ? "border-red-300 bg-red-500/10 text-red-600 hover:bg-red-500/20 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300"
                : "border-border/80 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
            title={alertsTooltip}
            aria-label={alertsTooltip}
          >
            <FlaskConical size={16} aria-hidden="true" />
            {unackAlertCount > 0 && (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 flex h-2.5 w-2.5"
              >
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-75" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-card" />
              </span>
            )}
          </button>
        )}

        {(() => {
          const displayName = me?.full_name || (user?.name ? officeName(user.name, locale) : roleLabel);
          const subtitle =
            [me?.designation, me?.department?.name].filter(Boolean).join(" · ") || roleLabel;
          const chipContent = (
            <>
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#001F54] text-white shadow-sm">
                <User size={14} />
              </div>
              <div className="hidden min-w-0 max-w-[160px] text-left md:block">
                <p className="truncate text-xs font-semibold leading-tight text-foreground">
                  {displayName}
                </p>
                <p className="truncate text-[10px] font-medium leading-tight text-foreground/70">
                  {subtitle}
                </p>
              </div>
            </>
          );
          if (isFacilityStaff) {
            return (
              <Link
                href="/profile"
                title={t("profile.viewMyProfile")}
                className="flex h-9 shrink-0 items-center gap-2 rounded-full border border-border/80 bg-muted/40 pl-1 pr-2.5 sm:pr-3 transition-colors hover:bg-muted/70"
              >
                {chipContent}
              </Link>
            );
          }
          return (
            <div className="flex h-9 shrink-0 items-center gap-2 rounded-full border border-border/80 bg-muted/40 pl-1 pr-2.5 sm:pr-3 transition-colors hover:bg-muted/70">
              {chipContent}
            </div>
          );
        })()}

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
