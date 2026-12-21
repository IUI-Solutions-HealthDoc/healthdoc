"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  Bed,
  Building2,
  Calendar,
  ChevronRight,
  ClipboardList,
  Droplets,
  FileText,
  FlaskConical,
  LayoutDashboard,
  Package,
  Pill,
  Radio,
  Receipt,
  RotateCcw,
  Search,
  Shirt,
  Shield,
  Sparkles,
  Stethoscope,
  Syringe,
  UserRound,
  UtensilsCrossed,
  Users,
  X,
  type LucideIcon,
  Wrench,
  Baby,
  QrCode,
} from "lucide-react";

import { ROLES, type Role } from "@/config/roles";
import { canRoleAccessPath } from "@/lib/auth/routes";
import { workspaceRoles } from "@/lib/auth";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import { HealthDocBrand } from "./HealthDocBrand";

type NavArea = "front_desk" | "clinical" | "diagnostics" | "finance" | "audit" | "admin" | "platform" | "monitoring" | "patient";

type NavItem = {
  href: string;
  labelKey: MessageKey;
  icon: LucideIcon;
  area: NavArea;
  roles: readonly Role[];
};

const AREA_KEYS: Record<NavArea, MessageKey> = {
  front_desk: "area.front_desk",
  clinical: "area.clinical",
  diagnostics: "area.diagnostics",
  finance: "area.finance",
  audit: "area.audit",
  admin: "area.admin",
  platform: "area.platform",
  monitoring: "area.monitoring",
  patient: "area.patient",
};

const ROLE_KEYS: Partial<Record<Role, MessageKey>> = {
  [ROLES.RECEPTIONIST]: "role.receptionist",
  [ROLES.DOCTOR]: "role.doctor",
  [ROLES.NURSE]: "role.nurse",
  [ROLES.LAB_TECH]: "role.lab_tech",
  [ROLES.RADIOLOGY_TECH]: "role.radiology_tech",
  [ROLES.PHARMACIST]: "role.pharmacist",
  [ROLES.EMERGENCY]: "role.emergency",
  [ROLES.SUPERVISOR]: "role.supervisor",
  [ROLES.BILLING]: "role.billing",
  [ROLES.ADMIN]: "role.admin",
  [ROLES.HOD]: "role.hod",
  [ROLES.AUDITOR]: "role.auditor",
  [ROLES.PATIENT]: "role.patient",
  [ROLES.SUPERADMIN]: "role.superadmin",
  [ROLES.MONITOR]: "role.monitor",
};

const NAV_ITEMS: readonly NavItem[] = [
  { href: "/superadmin", labelKey: "sidebar.facilities", icon: Building2, area: "platform", roles: [ROLES.SUPERADMIN] },
  { href: "/superadmin/officers", labelKey: "sidebar.controlRoomOfficers", icon: Shield, area: "platform", roles: [ROLES.SUPERADMIN] },
  { href: "/mch", labelKey: "sidebar.mch", icon: Baby, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE] },
  {
    href: "/equipment", labelKey: "sidebar.equipment", icon: Wrench, area: "clinical",
    roles: [ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR, ROLES.DOCTOR, ROLES.NURSE, ROLES.LAB_TECH, ROLES.RADIOLOGY_TECH],
  },
  // Ward services (0104): food, linen and cleaning for admitted patients.
  {
    href: "/kitchen", labelKey: "sidebar.kitchen", icon: UtensilsCrossed, area: "clinical",
    roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR],
  },
  { href: "/laundry", labelKey: "sidebar.laundry", icon: Shirt, area: "clinical", roles: [ROLES.NURSE, ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR] },
  { href: "/housekeeping", labelKey: "sidebar.housekeeping", icon: Sparkles, area: "clinical", roles: [ROLES.NURSE, ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR] },
  // A state/district officer is not a platform administrator (QA 12 Oct 2026).
  { href: "/monitor", labelKey: "sidebar.controlRoom", icon: LayoutDashboard, area: "monitoring", roles: [ROLES.MONITOR] },
  // Control-room tabs (QA 30 Nov 2026): one screen per question instead of one long page.
  { href: "/monitor/patients", labelKey: "monitor.tab.patients", icon: Users, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/monitor/doctors", labelKey: "monitor.tab.doctors", icon: Stethoscope, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/monitor/pharmacy", labelKey: "monitor.tab.pharmacy", icon: Pill, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/monitor/diseases", labelKey: "monitor.tab.diseases", icon: BarChart3, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/monitor/records", labelKey: "monitor.tab.records", icon: ClipboardList, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/monitor/diagnostics", labelKey: "monitor.tab.diagnostics", icon: FlaskConical, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/monitor/services", labelKey: "monitor.tab.services", icon: Bed, area: "monitoring", roles: [ROLES.MONITOR] },
  { href: "/hod", labelKey: "sidebar.hodDashboard", icon: LayoutDashboard, area: "clinical", roles: [ROLES.HOD] },
  { href: "/hod/doctors", labelKey: "sidebar.doctorActivity", icon: Stethoscope, area: "clinical", roles: [ROLES.HOD] },
  { href: "/receptionist/registration", labelKey: "sidebar.registration", icon: UserRound, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/receptionist/appointments", labelKey: "sidebar.appointments", icon: Calendar, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/receptionist/patient-search", labelKey: "sidebar.patientSearch", icon: Search, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/receptionist/queue", labelKey: "sidebar.queue", icon: Users, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/doctor/dashboard", labelKey: "sidebar.doctorQueue", icon: Stethoscope, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/my-patients", labelKey: "sidebar.myPatients", icon: Users, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/consultation", labelKey: "sidebar.consultation", icon: ClipboardList, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/orders", labelKey: "sidebar.orders", icon: FlaskConical, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/prescriptions", labelKey: "sidebar.prescriptions", icon: Pill, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/results", labelKey: "sidebar.results", icon: FileText, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/abdm", labelKey: "sidebar.abdmRecords", icon: FileText, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/pharmacy-approvals", labelKey: "sidebar.pharmacyApprovals", icon: Pill, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/nurse/ward-dashboard", labelKey: "sidebar.wardDashboard", icon: Bed, area: "clinical", roles: [ROLES.NURSE] },
  { href: "/nurse/emar", labelKey: "sidebar.emar", icon: ClipboardList, area: "clinical", roles: [ROLES.NURSE] },
  { href: "/ipd", labelKey: "sidebar.ipd", icon: Building2, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE] },
  { href: "/emergency", labelKey: "sidebar.emergency", icon: Stethoscope, area: "clinical", roles: [ROLES.EMERGENCY] },
  { href: "/supervisor/merges", labelKey: "sidebar.identityMerges", icon: Shield, area: "audit", roles: [ROLES.SUPERVISOR] },
  { href: "/consent", labelKey: "sidebar.consent", icon: FileText, area: "clinical", roles: [ROLES.RECEPTIONIST, ROLES.DOCTOR, ROLES.NURSE] },
  // Both pages existed and were reachable only by typing the URL (QA 12 Oct 2026).
  { href: "/ot", labelKey: "sidebar.operationTheatre", icon: Stethoscope, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.SUPERVISOR, ROLES.ADMIN] },
  { href: "/programs", labelKey: "sidebar.carePrograms", icon: ClipboardList, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.SUPERVISOR, ROLES.ADMIN] },
  { href: "/immunization", labelKey: "sidebar.immunization", icon: Syringe, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.ADMIN] },
  { href: "/forms", labelKey: "sidebar.clinicalForms", icon: FileText, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.ADMIN] },
  { href: "/lab", labelKey: "sidebar.laboratory", icon: FlaskConical, area: "diagnostics", roles: [ROLES.LAB_TECH, ROLES.DOCTOR] },
  { href: "/blood-bank", labelKey: "sidebar.bloodBank", icon: Droplets, area: "diagnostics", roles: [ROLES.LAB_TECH, ROLES.DOCTOR, ROLES.ADMIN] },
  { href: "/radiology", labelKey: "sidebar.radiology", icon: Radio, area: "diagnostics", roles: [ROLES.RADIOLOGY_TECH, ROLES.DOCTOR] },
  { href: "/pharmacy/prescription-queue", labelKey: "sidebar.pharmacyQueue", icon: Pill, area: "clinical", roles: [ROLES.PHARMACIST] },
  { href: "/pharmacy/dispense", labelKey: "sidebar.dispense", icon: Package, area: "clinical", roles: [ROLES.PHARMACIST] },
  { href: "/pharmacy/returns", labelKey: "sidebar.medicineReturns", icon: RotateCcw, area: "clinical", roles: [ROLES.PHARMACIST] },
  { href: "/pharmacy/stock-qr", labelKey: "sidebar.stockQr", icon: QrCode, area: "clinical", roles: [ROLES.PHARMACIST, ROLES.ADMIN] },
  { href: "/inventory", labelKey: "sidebar.inventory", icon: Package, area: "clinical", roles: [ROLES.PHARMACIST, ROLES.HOD] },
  { href: "/billing", labelKey: "sidebar.billing", icon: Receipt, area: "finance", roles: [ROLES.BILLING, ROLES.ADMIN] },
  { href: "/billing/tariffs", labelKey: "sidebar.tariffCatalogue", icon: Receipt, area: "finance", roles: [ROLES.BILLING, ROLES.ADMIN] },
  { href: "/reports", labelKey: "sidebar.reports", icon: BarChart3, area: "finance", roles: [ROLES.SUPERVISOR, ROLES.BILLING, ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/audit-viewer", labelKey: "sidebar.auditTrail", icon: Shield, area: "audit", roles: [ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/patient-portal", labelKey: "sidebar.myHealthRecord", icon: UserRound, area: "patient", roles: [ROLES.PATIENT] },
  { href: "/admin", labelKey: "sidebar.adminOverview", icon: LayoutDashboard, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/users", labelKey: "sidebar.users", icon: Users, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/account-requests", labelKey: "sidebar.accountRequests", icon: UserRound, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/permissions", labelKey: "sidebar.permissions", icon: Shield, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/departments", labelKey: "sidebar.departmentsRooms", icon: Building2, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/beds", labelKey: "sidebar.wardsBeds", icon: Bed, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/roster", labelKey: "sidebar.dutyRoster", icon: Calendar, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/diagnostics", labelKey: "sidebar.diagnostics", icon: FlaskConical, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/doctor-activity", labelKey: "sidebar.doctorActivity", icon: Stethoscope, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/abdm-sync", labelKey: "sidebar.abdmIdentityLinks", icon: Shield, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/hfr", labelKey: "sidebar.hfr", icon: Building2, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/data-protection", labelKey: "sidebar.dataProtection", icon: Shield, area: "admin", roles: [ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/admin/maintenance", labelKey: "sidebar.equipmentMaintenance", icon: Building2, area: "admin", roles: [ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR, ROLES.LAB_TECH, ROLES.RADIOLOGY_TECH] },
  { href: "/admin/integration", labelKey: "sidebar.integrationDlq", icon: Radio, area: "admin", roles: [ROLES.ADMIN, ROLES.AUDITOR] },
];

interface SidebarProps {
  open: boolean;
  setOpen: (value: boolean) => void;
}

export default function Sidebar({ open, setOpen }: SidebarProps) {
  const [query, setQuery] = useState("");
  const pathname = usePathname();
  const router = useRouter();
  const { user } = useAuth();
  const { t } = useLocale();
  const role = user?.role ?? null;
  const heldKey = workspaceRoles(user).join(",");
  const held = useMemo(() => (heldKey ? (heldKey.split(",") as Role[]) : []), [heldKey]);
  const roleLabel = role && ROLE_KEYS[role] ? t(ROLE_KEYS[role]!) : t("common.unassigned");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);

  const closeOnMobile = () => {
    if (!window.matchMedia("(min-width: 1024px)").matches) setOpen(false);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return NAV_ITEMS.filter((item) => {
      // Every workspace the person holds (a doctor who is also HOD sees both).
      if (!held.some((r) => item.roles.includes(r) && canRoleAccessPath(r, item.href))) return false;
      if (!q) return true;
      return t(item.labelKey).toLowerCase().includes(q);
    });
  }, [query, held, t]);

  const groups = useMemo(() => {
    const map = new Map<string, typeof filtered>();
    for (const item of filtered) {
      const key = t(AREA_KEYS[item.area]);
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [filtered, t]);

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label={t("sidebar.closeNav")}
          onClick={() => setOpen(false)}
          className="fixed inset-x-0 bottom-0 top-16 z-30 bg-black/40 lg:hidden"
        />
      )}

      <aside
        id="workspace-sidebar"
        aria-label={t("sidebar.workspaceNav")}
        // `inert` alone: it removes the closed drawer from the accessibility
        // tree AND moves focus out. aria-hidden on top of it was applied while
        // the clicked link still held focus, which Chrome blocks and logs.
        inert={!open}
        className={`fixed top-16 left-0 z-40 h-[calc(100vh-64px)] w-[260px] bg-card border-r border-border/80 shadow-md overflow-y-auto transition-transform duration-300 ease-in-out p-4 ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex items-center justify-between border-b border-border/70 pb-3">
          <div className="min-w-0 pr-2">
            <div className="lg:hidden mb-2">
              <HealthDocBrand size={32} subtitle={t("common.ui.hims")} />
            </div>
            <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              {t("common.role")}
            </span>
            <p className="truncate text-sm font-semibold text-foreground">
              {roleLabel}
            </p>
          </div>

          <button
            onClick={() => setOpen(false)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground transition"
            type="button"
            aria-label={t("sidebar.closeSidebar")}
          >
            <X size={18} />
          </button>
        </div>

        <div className="relative mt-4 mb-5">
          <Search
            size={16}
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-foreground/60"
          />
          <input
            type="text"
            id="workspace-sidebar-search"
            name="workspace_sidebar_search"
            aria-label={t("sidebar.searchModules")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("sidebar.searchModules")}
            className="w-full h-10 rounded-lg border border-border/80 bg-muted/40 pl-10 pr-3 text-xs font-medium text-foreground placeholder:text-muted-foreground outline-none focus:border-primary focus:bg-card focus:ring-2 focus:ring-primary/20 transition"
          />
        </div>

        <nav aria-label={t("common.ui.healthdocModules")} className="space-y-4">
          {groups.length === 0 ? (
            <p className="px-2 text-xs text-foreground/70">
              {query.trim() ? t("sidebar.noMatchingModules") : t("sidebar.noScreens")}
            </p>
          ) : (
            groups.map(([group, items]) => (
              <div key={group} className="space-y-1">
                <p className="px-2.5 mb-1.5 text-[10px] uppercase tracking-[1.5px] text-foreground/75 font-bold">
                  {group}
                </p>
                <div className="space-y-0.5">
                  {items.map((item) => {
                    const Icon = item.icon;
                    const active =
                      pathname === item.href ||
                      (item.href !== "/" && pathname.startsWith(`${item.href}/`) &&
                        !filtered.some((other) => other.href !== item.href &&
                          other.href.startsWith(`${item.href}/`) &&
                          (pathname === other.href || pathname.startsWith(`${other.href}/`))));
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        // Viewport prefetch fetched every sidebar route on
                        // mount, and again whenever the router state changed
                        // (~30 requests on /emergency). Prefetch only the
                        // route a pointer or keyboard is actually heading for.
                        prefetch={false}
                        onMouseEnter={() => router.prefetch(item.href)}
                        onFocus={() => router.prefetch(item.href)}
                        onClick={closeOnMobile}
                        aria-current={active ? "page" : undefined}
                        className={`group flex items-center justify-between rounded-lg px-3 py-2 text-xs font-semibold transition-all ${
                          active
                            ? "bg-primary/10 text-primary border-l-3 border-primary shadow-xs"
                            : "text-foreground/80 hover:bg-muted hover:text-foreground border-l-3 border-transparent"
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Icon
                            size={17}
                            className={`shrink-0 transition-colors ${
                              active
                                ? "text-primary"
                                : "text-muted-foreground group-hover:text-primary"
                            }`}
                          />
                          <span className="truncate">{t(item.labelKey)}</span>
                        </div>
                        <ChevronRight
                          size={14}
                          className={`shrink-0 transition-transform ${
                            active
                              ? "text-primary translate-x-0.5"
                              : "text-muted-foreground/40 group-hover:text-muted-foreground group-hover:translate-x-0.5"
                          }`}
                        />
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </nav>
      </aside>
    </>
  );
}
