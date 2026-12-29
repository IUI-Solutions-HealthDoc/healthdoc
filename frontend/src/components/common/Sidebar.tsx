"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Activity,
  Baby,
  BarChart3,
  Bed,
  Building2,
  Calendar,
  ClipboardCheck,
  ClipboardList,
  Cog,
  Droplets,
  FileText,
  FlaskConical,
  GitMerge,
  HeartPulse,
  KeyRound,
  Landmark,
  LayoutDashboard,
  Link2,
  Package,
  Pill,
  QrCode,
  Radio,
  Receipt,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  Shirt,
  SlidersHorizontal,
  Sparkles,
  Stethoscope,
  Syringe,
  Tags,
  UserPlus,
  UserRound,
  Users,
  UtensilsCrossed,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";

import { ROLES, type Role } from "@/config/roles";
import { canRoleAccessPath } from "@/lib/auth/routes";
import { workspaceRoles } from "@/lib/auth";
import { deskCounterLabel, useDeskCounter } from "@/features/receptionist/useDeskCounter";
import { roleLabel as labelForRole } from "@/lib/auth/role-labels";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import { HealthDocBrand } from "./HealthDocBrand";

type NavArea =
  | "admin"
  | "finance"
  | "compliance"
  | "hospital_services"
  | "clinical"
  | "diagnostics"
  | "front_desk"
  | "platform"
  | "monitoring"
  | "patient";

type NavItem = {
  href: string;
  labelKey: MessageKey;
  icon: LucideIcon;
  area: NavArea;
  areaByRole?: Partial<Record<Role, NavArea>>;
  labelKeyByRole?: Partial<Record<Role, MessageKey>>;
  roles: readonly Role[];
};

const AREA_KEYS: Record<NavArea, MessageKey> = {
  admin: "area.admin",
  finance: "area.finance",
  compliance: "area.compliance",
  hospital_services: "area.hospital_services",
  clinical: "area.clinical",
  diagnostics: "area.diagnostics",
  front_desk: "area.front_desk",
  platform: "area.platform",
  monitoring: "area.monitoring",
  patient: "area.patient",
};

const AREA_ICONS: Record<NavArea, LucideIcon> = {
  admin: SlidersHorizontal,
  finance: BarChart3,
  compliance: ShieldCheck,
  hospital_services: Wrench,
  clinical: Stethoscope,
  diagnostics: FlaskConical,
  front_desk: UserRound,
  platform: Landmark,
  monitoring: Activity,
  patient: HeartPulse,
};

const DEFAULT_AREA_ORDER: readonly NavArea[] = [
  "front_desk",
  "clinical",
  "diagnostics",
  "hospital_services",
  "finance",
  "compliance",
  "admin",
  "platform",
  "monitoring",
  "patient",
];

const AREA_ORDER_BY_ROLE: Partial<Record<Role, readonly NavArea[]>> = {
  [ROLES.ADMIN]: ["admin", "finance", "compliance", "hospital_services", "clinical", "diagnostics"],
  [ROLES.DOCTOR]: ["clinical", "diagnostics", "hospital_services", "finance", "compliance", "admin"],
  [ROLES.NURSE]: ["clinical", "hospital_services", "diagnostics", "finance", "compliance", "admin"],
  [ROLES.HOD]: ["clinical", "hospital_services", "diagnostics", "finance", "compliance", "admin"],
  [ROLES.SUPERVISOR]: ["hospital_services", "clinical", "compliance", "finance", "diagnostics", "admin"],
  [ROLES.AUDITOR]: ["compliance", "finance", "admin", "hospital_services", "clinical"],
  [ROLES.LAB_TECH]: ["diagnostics", "hospital_services", "clinical", "compliance", "finance"],
  [ROLES.RADIOLOGY_TECH]: ["diagnostics", "hospital_services", "clinical", "compliance", "finance"],
  [ROLES.RECEPTIONIST]: ["front_desk", "clinical", "diagnostics", "hospital_services"],
  [ROLES.PHARMACIST]: ["clinical", "hospital_services", "diagnostics", "finance"],
  [ROLES.BILLING]: ["finance", "compliance", "clinical"],
  [ROLES.EMERGENCY]: ["clinical", "diagnostics", "hospital_services"],
  [ROLES.SUPERADMIN]: ["platform", "monitoring", "admin"],
  [ROLES.MONITOR]: ["monitoring", "platform"],
  [ROLES.PATIENT]: ["patient"],
};

const NAV_ITEMS: readonly NavItem[] = [
  // Platform admin
  { href: "/superadmin", labelKey: "sidebar.facilities", icon: Landmark, area: "platform", roles: [ROLES.SUPERADMIN] },
  { href: "/superadmin/officers", labelKey: "sidebar.controlRoomOfficers", icon: Shield, area: "platform", roles: [ROLES.SUPERADMIN] },
  // State / district monitoring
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
  // Facility admin
  { href: "/admin", labelKey: "sidebar.adminOverview", icon: LayoutDashboard, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/users", labelKey: "sidebar.users", icon: Users, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/account-requests", labelKey: "sidebar.accountRequests", icon: UserPlus, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/permissions", labelKey: "sidebar.permissions", icon: KeyRound, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/departments", labelKey: "sidebar.departmentsRooms", icon: Building2, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/beds", labelKey: "sidebar.wardsBeds", icon: Bed, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/roster", labelKey: "sidebar.dutyRoster", icon: Calendar, area: "admin", roles: [ROLES.ADMIN] },
  { href: "/admin/diagnostics", labelKey: "sidebar.diagnostics", icon: FlaskConical, area: "admin", roles: [ROLES.ADMIN] },
  // Finance & reports
  { href: "/billing", labelKey: "sidebar.billing", icon: Receipt, area: "finance", roles: [ROLES.BILLING, ROLES.ADMIN] },
  { href: "/billing/tariffs", labelKey: "sidebar.tariffCatalogue", icon: Tags, area: "finance", roles: [ROLES.BILLING, ROLES.ADMIN] },
  { href: "/reports", labelKey: "sidebar.reports", icon: BarChart3, area: "finance", roles: [ROLES.SUPERVISOR, ROLES.BILLING, ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/admin/doctor-activity", labelKey: "sidebar.doctorActivity", icon: Activity, area: "finance", roles: [ROLES.ADMIN] },
  // Compliance & ABDM
  { href: "/audit-viewer", labelKey: "sidebar.auditTrail", icon: ClipboardCheck, area: "compliance", roles: [ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/admin/data-protection", labelKey: "sidebar.dataProtection", icon: ShieldCheck, area: "compliance", roles: [ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/admin/hfr", labelKey: "sidebar.hfr", icon: Landmark, area: "compliance", roles: [ROLES.ADMIN] },
  { href: "/admin/abdm-sync", labelKey: "sidebar.abdmIdentityLinks", icon: Link2, area: "compliance", roles: [ROLES.ADMIN] },
  { href: "/admin/integration", labelKey: "sidebar.integrationDlq", icon: Workflow, area: "compliance", roles: [ROLES.ADMIN, ROLES.AUDITOR] },
  { href: "/supervisor/merges", labelKey: "sidebar.identityMerges", icon: GitMerge, area: "compliance", roles: [ROLES.SUPERVISOR] },
  // Hospital services (split from clinical; pairs equipment with maintenance)
  {
    href: "/equipment",
    labelKey: "sidebar.equipment",
    icon: Cog,
    area: "hospital_services",
    roles: [ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR, ROLES.DOCTOR, ROLES.NURSE, ROLES.LAB_TECH, ROLES.RADIOLOGY_TECH],
  },
  {
    href: "/admin/maintenance",
    labelKey: "sidebar.equipmentMaintenance",
    icon: Wrench,
    area: "hospital_services",
    roles: [ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR, ROLES.LAB_TECH, ROLES.RADIOLOGY_TECH],
  },
  // Ward services (0104): food, linen and cleaning for admitted patients.
  {
    href: "/housekeeping",
    labelKey: "sidebar.housekeeping",
    icon: Sparkles,
    area: "hospital_services",
    roles: [ROLES.NURSE, ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR],
  },
  {
    href: "/kitchen",
    labelKey: "sidebar.kitchen",
    icon: UtensilsCrossed,
    area: "hospital_services",
    roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR],
  },
  {
    href: "/laundry",
    labelKey: "sidebar.laundry",
    icon: Shirt,
    area: "hospital_services",
    roles: [ROLES.NURSE, ROLES.ADMIN, ROLES.HOD, ROLES.SUPERVISOR],
  },
  // Front desk
  { href: "/receptionist/registration", labelKey: "sidebar.registration", icon: UserRound, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/receptionist/appointments", labelKey: "sidebar.appointments", icon: Calendar, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/receptionist/patient-search", labelKey: "sidebar.patientSearch", icon: Search, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  { href: "/receptionist/queue", labelKey: "sidebar.queue", icon: Users, area: "front_desk", roles: [ROLES.RECEPTIONIST] },
  // Clinical (and Clinical & blood bank for Admin)
  { href: "/hod", labelKey: "sidebar.hodDashboard", icon: LayoutDashboard, area: "clinical", roles: [ROLES.HOD] },
  { href: "/hod/doctors", labelKey: "sidebar.doctorActivity", icon: Stethoscope, area: "clinical", roles: [ROLES.HOD] },
  { href: "/doctor/dashboard", labelKey: "sidebar.doctorQueue", icon: Stethoscope, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/my-patients", labelKey: "sidebar.myPatients", icon: Users, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/consultation", labelKey: "sidebar.consultation", icon: ClipboardList, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/orders", labelKey: "sidebar.orders", icon: FlaskConical, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/prescriptions", labelKey: "sidebar.prescriptions", icon: Pill, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/results", labelKey: "sidebar.results", icon: FileText, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/abdm", labelKey: "sidebar.abdmRecords", icon: Link2, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/doctor/pharmacy-approvals", labelKey: "sidebar.pharmacyApprovals", icon: ClipboardCheck, area: "clinical", roles: [ROLES.DOCTOR] },
  { href: "/nurse/ward-dashboard", labelKey: "sidebar.wardDashboard", icon: Bed, area: "clinical", roles: [ROLES.NURSE] },
  { href: "/nurse/emar", labelKey: "sidebar.emar", icon: ClipboardList, area: "clinical", roles: [ROLES.NURSE] },
  { href: "/ipd", labelKey: "sidebar.ipd", icon: Building2, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE] },
  { href: "/mch", labelKey: "sidebar.mch", icon: Baby, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE] },
  { href: "/emergency", labelKey: "sidebar.emergency", icon: HeartPulse, area: "clinical", roles: [ROLES.EMERGENCY] },
  {
    href: "/consent",
    labelKey: "sidebar.consent",
    icon: FileText,
    area: "clinical",
    areaByRole: { [ROLES.RECEPTIONIST]: "front_desk" },
    roles: [ROLES.RECEPTIONIST, ROLES.DOCTOR, ROLES.NURSE],
  },
  // Both pages existed and were reachable only by typing the URL (QA 12 Oct 2026).
  { href: "/ot", labelKey: "sidebar.operationTheatre", icon: HeartPulse, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.SUPERVISOR, ROLES.ADMIN] },
  { href: "/lab", labelKey: "sidebar.laboratory", icon: FlaskConical, area: "diagnostics", roles: [ROLES.LAB_TECH, ROLES.DOCTOR] },
  {
    href: "/blood-bank",
    labelKey: "sidebar.bloodBank",
    icon: Droplets,
    area: "diagnostics",
    areaByRole: { [ROLES.ADMIN]: "clinical" },
    roles: [ROLES.LAB_TECH, ROLES.DOCTOR, ROLES.ADMIN],
  },
  { href: "/radiology", labelKey: "sidebar.radiology", icon: Radio, area: "diagnostics", roles: [ROLES.RADIOLOGY_TECH, ROLES.DOCTOR] },
  { href: "/programs", labelKey: "sidebar.carePrograms", icon: ClipboardList, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.SUPERVISOR, ROLES.ADMIN] },
  { href: "/immunization", labelKey: "sidebar.immunization", icon: Syringe, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.ADMIN] },
  { href: "/forms", labelKey: "sidebar.clinicalForms", icon: FileText, area: "clinical", roles: [ROLES.DOCTOR, ROLES.NURSE, ROLES.ADMIN] },
  // Pharmacy
  { href: "/pharmacy/prescription-queue", labelKey: "sidebar.pharmacyQueue", icon: Pill, area: "clinical", roles: [ROLES.PHARMACIST] },
  { href: "/pharmacy/dispense", labelKey: "sidebar.dispense", icon: Package, area: "clinical", roles: [ROLES.PHARMACIST] },
  { href: "/pharmacy/returns", labelKey: "sidebar.medicineReturns", icon: RotateCcw, area: "clinical", roles: [ROLES.PHARMACIST] },
  {
    href: "/pharmacy/stock-qr",
    labelKey: "sidebar.stockQr",
    icon: QrCode,
    area: "clinical",
    areaByRole: { [ROLES.ADMIN]: "hospital_services" },
    roles: [ROLES.PHARMACIST, ROLES.ADMIN],
  },
  { href: "/inventory", labelKey: "sidebar.inventory", icon: Package, area: "clinical",
    areaByRole: { [ROLES.ADMIN]: "hospital_services", [ROLES.DOCTOR]: "hospital_services", [ROLES.NURSE]: "hospital_services" },
    roles: [ROLES.PHARMACIST, ROLES.HOD, ROLES.ADMIN, ROLES.DOCTOR, ROLES.NURSE],
    // Everyone outside the store gets only the indents there, and the page is titled so.
    labelKeyByRole: {
      [ROLES.HOD]: "sidebar.departmentIndents",
      [ROLES.DOCTOR]: "sidebar.departmentIndents",
      [ROLES.NURSE]: "sidebar.departmentIndents",
    } },
  // Patient portal
  { href: "/patient-portal", labelKey: "sidebar.myHealthRecord", icon: UserRound, area: "patient", roles: [ROLES.PATIENT] },
];

function itemLabelKey(item: NavItem, primaryRole: Role | null): MessageKey {
  return (primaryRole && item.labelKeyByRole?.[primaryRole]) || item.labelKey;
}

function resolveItemArea(item: NavItem, primaryRole: Role | null): NavArea {
  if (primaryRole && item.areaByRole?.[primaryRole]) {
    return item.areaByRole[primaryRole]!;
  }
  return item.area;
}

function areaLabelKey(area: NavArea, primaryRole: Role | null): MessageKey {
  if (area === "clinical" && primaryRole === ROLES.ADMIN) {
    return "area.clinical_blood_bank";
  }
  return AREA_KEYS[area];
}

function isRouteActive(pathname: string, href: string, allItems: readonly NavItem[]): boolean {
  if (pathname === href) return true;
  if (href === "/" || !pathname.startsWith(`${href}/`)) return false;
  return !allItems.some(
    (other) =>
      other.href !== href &&
      other.href.startsWith(`${href}/`) &&
      (pathname === other.href || pathname.startsWith(`${other.href}/`)),
  );
}

interface SidebarProps {
  open: boolean;
  setOpen: (value: boolean) => void;
}

export default function Sidebar({ open, setOpen }: SidebarProps) {
  const [query, setQuery] = useState("");
  const [selectedArea, setSelectedArea] = useState<NavArea | null>(null);
  const pathname = usePathname();
  const router = useRouter();
  const { user } = useAuth();
  const { t } = useLocale();
  const role = user?.role ?? null;
  const heldKey = workspaceRoles(user).join(",");
  const held = useMemo(() => (heldKey ? (heldKey.split(",") as Role[]) : []), [heldKey]);
  const roleLabel = role ? labelForRole(t, role) : t("common.unassigned");
  const { counter, setDeskCounter, availableCounters } = useDeskCounter();

  useEffect(() => {
    // Escape closes the menu only where it lies over the page. Beside the page
    // it belongs there, and closing it meant that Escape in a form or a window
    // hid the menu instead.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !window.matchMedia("(min-width: 1024px)").matches) setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);

  const closeOnMobile = () => {
    if (!window.matchMedia("(min-width: 1024px)").matches) setOpen(false);
  };

  // Every accessible route for this user's held roles, before search filtering.
  const accessibleItems = useMemo(
    () =>
      NAV_ITEMS.filter((item) =>
        held.some((r) => item.roles.includes(r) && canRoleAccessPath(r, item.href)),
      ),
    [held],
  );

  // Ordered sections based on the user's primary role priority.
  const sections = useMemo(() => {
    const byArea = new Map<NavArea, NavItem[]>();
    for (const item of accessibleItems) {
      const area = resolveItemArea(item, role);
      const list = byArea.get(area) ?? [];
      list.push(item);
      byArea.set(area, list);
    }

    const preferredOrder = (role && AREA_ORDER_BY_ROLE[role]) || DEFAULT_AREA_ORDER;
    const orderedAreas: NavArea[] = [];
    for (const area of preferredOrder) {
      if (byArea.has(area) && !orderedAreas.includes(area)) orderedAreas.push(area);
    }
    for (const area of DEFAULT_AREA_ORDER) {
      if (byArea.has(area) && !orderedAreas.includes(area)) orderedAreas.push(area);
    }

    return orderedAreas.map((area) => ({
      area,
      label: t(areaLabelKey(area, role)),
      icon: AREA_ICONS[area],
      items: byArea.get(area)!,
    }));
  }, [accessibleItems, role, t]);

  // Identify which section owns the current pathname so the rail stays synced
  // on direct URL visits, browser back/forward, and /admin hub card clicks.
  const routeArea = useMemo<NavArea | null>(() => {
    const current = accessibleItems.find((item) => isRouteActive(pathname, item.href, accessibleItems));
    return current ? resolveItemArea(current, role) : null;
  }, [accessibleItems, pathname, role]);

  useEffect(() => {
    if (routeArea) {
      setSelectedArea(routeArea);
    } else if (sections.length > 0) {
      setSelectedArea((prev) =>
        prev && sections.some((section) => section.area === prev) ? prev : sections[0].area,
      );
    }
  }, [routeArea, sections]);

  const activeArea: NavArea | null =
    (selectedArea && sections.some((section) => section.area === selectedArea)
      ? selectedArea
      : routeArea && sections.some((section) => section.area === routeArea)
        ? routeArea
        : sections[0]?.area) ?? null;

  const activeSection = sections.find((section) => section.area === activeArea) ?? sections[0] ?? null;
  const showRail = sections.length > 1;
  const trimmedQuery = query.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  // Cross-section global search across every accessible module for this user.
  const searchSections = useMemo(() => {
    if (!isSearching) return [];
    return sections
      .map((section) => ({
        ...section,
        items: section.items.filter(
          (item) =>
            t(itemLabelKey(item, role)).toLowerCase().includes(trimmedQuery) ||
            section.label.toLowerCase().includes(trimmedQuery),
        ),
      }))
      .filter((section) => section.items.length > 0);
  }, [isSearching, role, sections, t, trimmedQuery]);

  const renderLink = (item: NavItem) => {
    const Icon = item.icon;
    const active = isRouteActive(pathname, item.href, accessibleItems);
    return (
      <Link
        key={item.href}
        href={item.href}
        // Viewport prefetch fetched every sidebar route on mount, and again
        // whenever the router state changed (~30 requests on /emergency).
        // Prefetch only the route a pointer or keyboard is actually heading for.
        prefetch={false}
        onMouseEnter={() => router.prefetch(item.href)}
        onFocus={() => router.prefetch(item.href)}
        onClick={() => {
          if (isSearching) setQuery("");
          closeOnMobile();
        }}
        aria-current={active ? "page" : undefined}
        className={`group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors ${
          active
            ? "bg-primary/10 font-semibold text-primary border-l-[3px] border-primary"
            : "text-foreground/80 hover:bg-muted hover:text-foreground border-l-[3px] border-transparent"
        }`}
      >
        <Icon
          size={16}
          className={`shrink-0 transition-colors ${
            active ? "text-primary" : "text-muted-foreground group-hover:text-primary"
          }`}
          aria-hidden="true"
        />
        <span className="truncate">{t(itemLabelKey(item, role))}</span>
      </Link>
    );
  };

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
        className={`fixed top-16 left-0 z-40 flex h-[calc(100vh-64px)] w-[260px] bg-card border-r border-border/80 shadow-md transition-transform duration-300 ease-in-out ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        {showRail ? (
          <div
            role="toolbar"
            aria-label={t("sidebar.sectionsLabel")}
            aria-orientation="vertical"
            className="flex w-[52px] shrink-0 flex-col items-center gap-1.5 border-r border-border/70 bg-muted/30 py-3 px-1.5 overflow-y-auto"
          >
            {sections.map((section) => {
              const SectionIcon = section.icon;
              const isSelected = !isSearching && section.area === activeArea;
              const hasActiveRoute = section.area === routeArea;
              return (
                <button
                  key={section.area}
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setSelectedArea(section.area);
                  }}
                  title={section.label}
                  aria-label={section.label}
                  aria-pressed={isSelected}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors focus:outline-none focus:ring-2 focus:ring-primary/20 ${
                    isSelected
                      ? "bg-primary text-primary-foreground shadow-xs"
                      : hasActiveRoute
                        ? "bg-primary/10 text-primary hover:bg-primary/15"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <SectionIcon size={18} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-border/70 px-3 py-3">
            <div className="min-w-0 pr-1">
              <div className="mb-2 lg:hidden">
                <HealthDocBrand size={30} subtitle={t("common.ui.hims")} />
              </div>
              <p className="truncate text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                {roleLabel}
              </p>
              <p className="truncate text-xs font-semibold text-foreground">
                {isSearching
                  ? t("sidebar.searchResults")
                  : activeSection?.label ?? roleLabel}
              </p>
            </div>

            <button
              onClick={() => setOpen(false)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition"
              type="button"
              aria-label={t("sidebar.closeSidebar")}
            >
              <X size={16} />
            </button>
          </div>

          {/* The top bar has no room for this on a phone. */}
          {held.includes(ROLES.RECEPTIONIST) ? (
            <label className="mx-3 mt-3 block text-xs font-medium text-muted-foreground sm:hidden">
              {t("counter.label")}
              <select
                id="sidebar-desk-counter"
                name="desk_counter"
                value={counter}
                onChange={(event) => setDeskCounter(event.target.value)}
                className="mt-1 h-9 w-full rounded-md border border-border/80 bg-card px-2 text-sm font-semibold text-foreground"
              >
                {availableCounters.map((item) => (
                  <option key={item} value={item}>
                    {deskCounterLabel(t, item)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="px-3 pt-3 pb-2">
            <div className="relative">
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="text"
                id="workspace-sidebar-search"
                name="workspace_sidebar_search"
                aria-label={t("sidebar.searchModules")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("sidebar.searchModules")}
                className="h-9 w-full rounded-md border border-border/80 bg-muted/40 pl-8 pr-7 text-xs font-medium text-foreground placeholder:text-muted-foreground outline-none transition focus:border-primary focus:bg-card focus:ring-2 focus:ring-primary/20"
              />
              {isSearching ? (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label={t("sidebar.clearSearch")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
          </div>

          <nav
            aria-label={t("common.ui.healthdocModules")}
            className="flex-1 overflow-y-auto px-2 pb-4 pt-1 space-y-3"
          >
            {sections.length === 0 ? (
              <p className="px-2 text-xs text-muted-foreground">
                {t("sidebar.noScreens")}
              </p>
            ) : isSearching ? (
              searchSections.length === 0 ? (
                <p className="px-2 text-xs text-muted-foreground">
                  {t("sidebar.noMatchingModules")}
                </p>
              ) : (
                searchSections.map((section) => (
                  <div key={section.area} className="space-y-1">
                    <p className="px-2.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                      {section.label}
                    </p>
                    <div className="space-y-0.5">
                      {section.items.map(renderLink)}
                    </div>
                  </div>
                ))
              )
            ) : (
              sections.map((section) => {
                const isHidden = showRail && section.area !== activeArea;
                return (
                  <div
                    key={section.area}
                    hidden={isHidden}
                    className="space-y-0.5"
                  >
                    {section.items.map(renderLink)}
                  </div>
                );
              })
            )}
          </nav>
        </div>
      </aside>
    </>
  );
}
