"use client";

import { toast } from "@/components/ui/toast";
import { formatDate, localToday } from "@/lib/dates";
import { useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Droplet,
  GitBranch,
  Package,
  Plus,
  ShieldCheck,
  TestTube,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import { createBloodUnit, splitBloodUnitComponents, updateBloodUnit } from "../api";
import { workspaceRoles } from "@/lib/auth";
import { useClinicalWrite } from "@/lib/useClinicalWrite";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import {
  formatBloodGroup,
  formatComponentType,
  type BloodComponentType,
  type BloodDonor,
  type BloodUnit,
  type ScreeningStatus,
} from "../types";

interface BloodInventoryGridProps {
  units: BloodUnit[];
  donors: BloodDonor[];
  onRefresh: () => void;
  onOpenCrossmatch: (unit: BloodUnit) => void;
  onGoToDonors?: () => void;
}

const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];

const COMPONENT_OPTIONS: Array<{ value: BloodComponentType; label: string }> = [
  { value: "whole_blood", label: "Whole Blood" },
  { value: "packed_rbc", label: "Packed RBC (PRBC)" },
  { value: "ffp", label: "Fresh Frozen Plasma (FFP)" },
  { value: "platelets", label: "Platelet Concentrate" },
  { value: "cryoprecipitate", label: "Cryoprecipitate" },
];

function daysUntil(expiryDate: string, todayIso: string): number {
  const [ey, em, ed] = expiryDate.split("-").map(Number);
  const [ty, tm, td] = todayIso.split("-").map(Number);
  if (!ey || !em || !ed || !ty || !tm || !td) return 999;
  const expMs = Date.UTC(ey, em - 1, ed);
  const todayMs = Date.UTC(ty, tm - 1, td);
  return Math.round((expMs - todayMs) / 86_400_000);
}

export function BloodInventoryGrid({
  units,
  donors,
  onRefresh,
  onOpenCrossmatch,
  onGoToDonors,
}: BloodInventoryGridProps) {
  const { t, locale } = useLocale();
  const { user } = useAuth();
  const roles = workspaceRoles(user);
  const canManageInventory = roles.some((r) => r === "lab_tech" || r === "admin");
  const canCrossmatch = roles.some((r) => r === "lab_tech" || r === "doctor" || r === "admin");

  const today = localToday();
  const eligibleDonors = donors.filter((d) => d.is_eligible);

  const [selectedGroup, setSelectedGroup] = useState<string>("all");
  const [selectedStatus, setSelectedStatus] = useState<string>("all");
  const [isCollectModalOpen, setIsCollectModalOpen] = useState<boolean>(false);

  // Collect form state — no default O+ pre-selection
  const [unitNumber, setUnitNumber] = useState<string>("");
  const [donorId, setDonorId] = useState<string>("");
  const [bloodGroup, setBloodGroup] = useState<string>("");
  const [rhFactor, setRhFactor] = useState<string>("");
  const [componentType, setComponentType] = useState<BloodComponentType>("whole_blood");
  const [screening, setScreening] = useState<ScreeningStatus>("pending");
  const [volumeMl, setVolumeMl] = useState<number>(350);
  const [expiryDate, setExpiryDate] = useState<string>("");

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const write = useClinicalWrite();

  // TTI screening / discard modal
  const [screeningUnit, setScreeningUnit] = useState<BloodUnit | null>(null);
  const [ttiHiv, setTtiHiv] = useState("non_reactive");
  const [ttiHbv, setTtiHbv] = useState("non_reactive");
  const [ttiHcv, setTtiHcv] = useState("non_reactive");
  const [ttiMalaria, setTtiMalaria] = useState("non_reactive");
  const [ttiSyphilis, setTtiSyphilis] = useState("non_reactive");
  const [targetScreening, setTargetScreening] = useState<ScreeningStatus>("passed");
  const [discardReason, setDiscardReason] = useState("");
  const [discardOnlyMode, setDiscardOnlyMode] = useState(false);
  const [unitActionBusy, setUnitActionBusy] = useState(false);
  const [unitActionError, setUnitActionError] = useState<string | null>(null);

  // Split components modal
  const [splitUnit, setSplitUnit] = useState<BloodUnit | null>(null);
  const [splitPrbcBag, setSplitPrbcBag] = useState("");
  const [splitPrbcVol, setSplitPrbcVol] = useState(250);
  const [splitPrbcExp, setSplitPrbcExp] = useState("");
  const [splitFfpBag, setSplitFfpBag] = useState("");
  const [splitFfpVol, setSplitFfpVol] = useState(200);
  const [splitFfpExp, setSplitFfpExp] = useState("");
  const [includeFfp, setIncludeFfp] = useState(true);
  const [splitBusy, setSplitBusy] = useState(false);
  const [splitError, setSplitError] = useState<string | null>(null);

  const filteredUnits = units.filter((u) => {
    const fullGroup = formatBloodGroup(u.blood_group, u.rh_factor);
    if (selectedGroup !== "all" && fullGroup !== selectedGroup) return false;
    if (selectedStatus !== "all" && u.status !== selectedStatus) return false;
    return true;
  });

  // Calculate stock levels per group
  const stockByGroup: Record<string, number> = {};
  BLOOD_GROUPS.forEach((bg) => {
    stockByGroup[bg] = units.filter(
      (u) =>
        formatBloodGroup(u.blood_group, u.rh_factor) === bg &&
        u.status === "available" &&
        u.screening_status === "passed" &&
        u.expiry_date >= today,
    ).length;
  });

  const nearExpiryCount = units.filter((u) => {
    if (u.status !== "available" && u.status !== "reserved") return false;
    const d = daysUntil(u.expiry_date, today);
    return d >= 0 && d <= 7;
  }).length;

  const handleCollect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || !write.isCurrent()) return;
    setError(null);
    if (!bloodGroup || !rhFactor) {
      setError(t("bloodBank.msg.chooseGroupAndRh"));
      return;
    }
    try {
      setIsSubmitting(true);
      await write.run(
        {
          bag_number: unitNumber.trim(),
          donor_id: donorId,
          blood_group: bloodGroup + rhFactor,
          volume_ml: volumeMl,
          expiry_date: expiryDate,
          screening_status: screening,
          component_type: componentType,
        },
        createBloodUnit,
      );
      if (!write.isCurrent()) return;
      setIsCollectModalOpen(false);
      toast.success(t("bloodBank.msg.unitSaved", { bag: unitNumber.trim() }));
      setUnitNumber("");
      setDonorId("");
      setBloodGroup("");
      setRhFactor("");
      setComponentType("whole_blood");
      setExpiryDate("");
      setScreening("pending");
      onRefresh();
    } catch (err: unknown) {
      if (write.isCurrent()) {
        setError(err instanceof Error ? err.message : t("bloodBank.collect.errAddUnit"));
      }
    } finally {
      if (write.isCurrent()) setIsSubmitting(false);
    }
  };

  const openScreeningModal = (u: BloodUnit, discardMode = false) => {
    setScreeningUnit(u);
    setDiscardOnlyMode(discardMode);
    const details = u.screening_details || {};
    setTtiHiv(details.hiv || "non_reactive");
    setTtiHbv(details.hbv || "non_reactive");
    setTtiHcv(details.hcv || "non_reactive");
    setTtiMalaria(details.malaria || "non_reactive");
    setTtiSyphilis(details.syphilis || "non_reactive");
    setTargetScreening(u.screening_status === "failed" ? "failed" : "passed");
    setDiscardReason(u.discard_reason || "");
    setUnitActionError(null);
  };

  const handleSaveUnitUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!screeningUnit || unitActionBusy) return;
    setUnitActionBusy(true);
    setUnitActionError(null);
    try {
      if (discardOnlyMode) {
        if (!discardReason.trim()) {
          setUnitActionError(t("bloodBank.msg.discardReasonRequired"));
          setUnitActionBusy(false);
          return;
        }
        await updateBloodUnit(screeningUnit.id, {
          status: "discarded",
          discard_reason: discardReason.trim(),
        });
      } else {
        const screeningDetails = {
          hiv: ttiHiv,
          hbv: ttiHbv,
          hcv: ttiHcv,
          malaria: ttiMalaria,
          syphilis: ttiSyphilis,
        };
        const anyReactive = Object.values(screeningDetails).some((v) => v === "reactive");
        const finalStatus: ScreeningStatus = anyReactive ? "failed" : targetScreening;
        await updateBloodUnit(screeningUnit.id, {
          screening_status: finalStatus,
          screening_details: screeningDetails,
          discard_reason:
            finalStatus === "failed"
              ? discardReason.trim() || "Reactive TTI screening"
              : null,
        });
      }
      setScreeningUnit(null);
      toast.success(t(discardOnlyMode ? "bloodBank.msg.unitDiscarded" : "bloodBank.msg.unitScreeningSaved"));
      onRefresh();
    } catch (err: unknown) {
      setUnitActionError(err instanceof Error ? err.message : t("bloodBank.msg.unitUpdateFailed"));
    } finally {
      setUnitActionBusy(false);
    }
  };

  const openSplitModal = (u: BloodUnit) => {
    const baseBag = u.bag_number || u.id.slice(0, 8).toUpperCase();
    setSplitUnit(u);
    setSplitPrbcBag(`${baseBag}-PRBC`);
    setSplitPrbcVol(250);
    setSplitPrbcExp(u.expiry_date);
    setSplitFfpBag(`${baseBag}-FFP`);
    setSplitFfpVol(200);
    setSplitFfpExp(u.expiry_date);
    setIncludeFfp(true);
    setSplitError(null);
  };

  const handleSplitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!splitUnit || splitBusy) return;
    setSplitBusy(true);
    setSplitError(null);
    try {
      const components: Array<{
        bag_number: string;
        component_type: "packed_rbc" | "ffp" | "platelets" | "cryoprecipitate";
        volume_ml: number;
        expiry_date: string;
      }> = [
        {
          bag_number: splitPrbcBag.trim(),
          component_type: "packed_rbc",
          volume_ml: splitPrbcVol,
          expiry_date: splitPrbcExp,
        },
      ];
      if (includeFfp) {
        components.push({
          bag_number: splitFfpBag.trim(),
          component_type: "ffp",
          volume_ml: splitFfpVol,
          expiry_date: splitFfpExp,
        });
      }
      await splitBloodUnitComponents(splitUnit.id, { components }, crypto.randomUUID());
      setSplitUnit(null);
      toast.success(t("bloodBank.msg.unitSplit"));
      onRefresh();
    } catch (err: unknown) {
      setSplitError(err instanceof Error ? err.message : t("bloodBank.msg.unitSplitFailed"));
    } finally {
      setSplitBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* 8-cell Blood Stock Dashboard */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
            {t("bloodBank.inventory.summaryTitle")}
          </h3>
          {nearExpiryCount > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 border border-amber-500/30 px-2.5 py-0.5 text-[11px] font-bold text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" />
              {nearExpiryCount} unit{nearExpiryCount === 1 ? "" : "s"} expiring within 7 days
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
          {BLOOD_GROUPS.map((bg) => {
            const count = stockByGroup[bg] || 0;
            const isLow = count === 0;
            return (
              <div
                key={bg}
                onClick={() => setSelectedGroup(selectedGroup === bg ? "all" : bg)}
                className={`cursor-pointer rounded-2xl border p-3.5 transition-all text-center ${
                  selectedGroup === bg
                    ? "border-primary bg-primary/10 ring-2 ring-primary"
                    : isLow
                    ? "border-destructive/40 bg-destructive/5 hover:border-destructive"
                    : "border-border bg-card hover:border-primary/50"
                }`}
              >
                <div className="text-sm font-black tracking-tight text-foreground">{bg}</div>
                <div className="text-2xl font-black mt-1 text-foreground">{count}</div>
                <div className="text-[10px] uppercase font-bold text-muted-foreground mt-0.5">
                  {count === 1 ? t("bloodBank.inventory.unit") : t("bloodBank.inventory.units")}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Filter and Action Header */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-card border border-border p-4 rounded-2xl shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 bg-muted p-1 rounded-xl border border-border">
            <span className="text-[11px] font-semibold text-muted-foreground px-2">{t("bloodBank.inventory.filterGroup")}</span>
            <select
              value={selectedGroup}
              onChange={(e) => setSelectedGroup(e.target.value)}
              className="bg-background text-xs font-semibold rounded-lg px-2 py-1 border-0 focus:ring-1 focus:ring-primary"
            >
              <option value="all">{t("bloodBank.filter.allGroups")}</option>
              {BLOOD_GROUPS.map((bg) => (
                <option key={bg} value={bg}>
                  {bg}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1 bg-muted p-1 rounded-xl border border-border">
            <span className="text-[11px] font-semibold text-muted-foreground px-2">{t("bloodBank.inventory.filterStatus")}</span>
            <select
              value={selectedStatus}
              onChange={(e) => setSelectedStatus(e.target.value)}
              className="bg-background text-xs font-semibold rounded-lg px-2 py-1 border-0 focus:ring-1 focus:ring-primary"
            >
              <option value="all">{t("bloodBank.filter.allStatuses")}</option>
              <option value="available">{t("bloodBank.status.available")}</option>
              <option value="reserved">{t("bloodBank.status.reserved")}</option>
              <option value="issued">{t("bloodBank.status.issued")}</option>
              <option value="quarantined">{t("bloodBank.status.quarantined")}</option>
              <option value="discarded">Discarded</option>
              <option value="expired">Expired</option>
            </select>
          </div>
        </div>

        {canManageInventory && (
          <button
            type="button"
            onClick={() => {
              setError(null);
              setIsCollectModalOpen(true);
            }}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-rose-500 transition-colors"
          >
            <Plus className="h-4 w-4" />
            {t("bloodBank.inventory.logCollection")}
          </button>
        )}
      </div>

      {/* Units Table */}
      <div className="rounded-2xl border border-border bg-card overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-muted/50 text-muted-foreground font-semibold">
              <tr>
                <th className="p-3">{t("bloodBank.col.unitBag")}</th>
                <th className="p-3">{t("bloodBank.col.bloodGroup")}</th>
                <th className="p-3">{t("bloodBank.col.component")}</th>
                <th className="p-3">{t("bloodBank.col.volume")}</th>
                <th className="p-3">{t("bloodBank.col.collected")}</th>
                <th className="p-3">{t("bloodBank.col.expiry")}</th>
                <th className="p-3">{t("bloodBank.col.screening")}</th>
                <th className="p-3">{t("common.status")}</th>
                <th className="p-3 text-right">{t("bloodBank.col.actions")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filteredUnits.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-8 text-center text-muted-foreground">
                    <Package className="h-8 w-8 mx-auto mb-2 opacity-30 text-rose-500" />
                    {t("bloodBank.inventory.empty")}
                  </td>
                </tr>
              ) : (
                filteredUnits.map((u) => {
                  const daysLeft = daysUntil(u.expiry_date, today);
                  const isExpired = daysLeft < 0;
                  const isNearExpiry = !isExpired && daysLeft <= 7 && (u.status === "available" || u.status === "reserved");
                  const isAvailable =
                    u.status === "available" &&
                    u.screening_status === "passed" &&
                    !isExpired;
                  const canSplit =
                    canManageInventory &&
                    (u.component_type || "whole_blood") === "whole_blood" &&
                    (u.status === "available" || u.status === "quarantined") &&
                    !isExpired;
                  return (
                    <tr
                      key={u.id}
                      className={`hover:bg-muted/30 ${
                        isNearExpiry ? "bg-amber-500/5" : isExpired && u.status === "available" ? "bg-destructive/5" : ""
                      }`}
                    >
                      <td className="p-3 font-mono font-bold text-foreground">
                        {u.bag_number || u.unit_number || u.id.slice(0, 8).toUpperCase()}
                      </td>
                      <td className="p-3">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-black bg-rose-500/10 text-rose-600 dark:text-rose-400">
                          {formatBloodGroup(u.blood_group, u.rh_factor)}
                        </span>
                      </td>
                      <td className="p-3 text-muted-foreground">
                        {formatComponentType(u.component_type)}
                      </td>
                      <td className="p-3 font-mono">{t("bloodBank.ui.volumeMlMl", { volume_ml: u.volume_ml })}</td>
                      <td className="p-3 font-mono text-muted-foreground">
                        {formatDate(u.collected_at ?? u.collection_date, locale)}
                      </td>
                      <td className="p-3 font-mono">
                        <div className="flex flex-col gap-0.5">
                          <span className={isExpired ? "text-destructive font-semibold" : isNearExpiry ? "text-amber-700 dark:text-amber-300 font-semibold" : "text-muted-foreground"}>
                            {formatDate(u.expiry_date, locale)}
                          </span>
                          {isNearExpiry && (
                            <span className="inline-flex items-center gap-1 w-fit rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                              <AlertTriangle className="h-2.5 w-2.5" />
                              {daysLeft === 0 ? t("bloodBank.unit.expiresToday") : t("bloodBank.unit.expiresInDays", { count: daysLeft ?? 0 })}
                            </span>
                          )}
                          {isExpired && u.status !== "issued" && u.status !== "discarded" && (
                            <span className="inline-flex items-center gap-1 w-fit rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-bold text-destructive">
                              {t("bloodBank.unit.expired")}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="p-3">
                        {u.screening_status === "passed" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="h-3 w-3" /> {t("bloodBank.screening.passed")}
                          </span>
                        ) : u.screening_status === "failed" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-[10px] font-semibold text-destructive">
                            <AlertTriangle className="h-3 w-3" /> {t("bloodBank.screening.failed")}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                            <Clock className="h-3 w-3" /> {t("bloodBank.screening.pending")}
                          </span>
                        )}
                      </td>
                      <td className="p-3">
                        <span
                          title={u.discard_reason || undefined}
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold capitalize ${
                            u.status === "available" && u.screening_status === "passed" && !isExpired
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                              : u.status === "reserved"
                              ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                              : u.status === "issued"
                              ? "bg-blue-500/10 text-blue-600 dark:text-blue-400"
                              : u.status === "discarded" || u.status === "expired"
                              ? "bg-destructive/10 text-destructive"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {(["available", "reserved", "issued", "quarantined"] as const).includes(
                            u.status as "available" | "reserved" | "issued" | "quarantined",
                          )
                            ? t(`bloodBank.status.${u.status}` as MessageKey)
                            : u.status}
                        </span>
                      </td>
                      <td className="p-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5 flex-wrap">
                          {canCrossmatch && isAvailable && (
                            <button
                              type="button"
                              onClick={() => onOpenCrossmatch(u)}
                              className="inline-flex items-center gap-1 rounded-lg bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary hover:bg-primary hover:text-primary-foreground transition-colors"
                            >
                              <TestTube className="h-3.5 w-3.5" />
                              {t("bloodBank.action.crossmatch")}
                            </button>
                          )}
                          {canManageInventory && u.status === "quarantined" && (
                            <button
                              type="button"
                              onClick={() => openScreeningModal(u, false)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/10 px-2 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/20 transition-colors"
                            >
                              <ShieldCheck className="h-3.5 w-3.5" />
                              TTI Screen
                            </button>
                          )}
                          {canSplit && (
                            <button
                              type="button"
                              onClick={() => openSplitModal(u)}
                              className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                              title="Separate whole blood into PRBC / FFP components"
                            >
                              <GitBranch className="h-3 w-3" />
                              Split
                            </button>
                          )}
                          {canManageInventory && u.status !== "issued" && u.status !== "discarded" && (
                            <button
                              type="button"
                              onClick={() => openScreeningModal(u, true)}
                              className="inline-flex items-center gap-1 rounded-lg border border-destructive/30 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 transition-colors"
                              title="Discard unit"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                          {!isAvailable && !canManageInventory && (
                            <span className="text-muted-foreground text-[11px]">—</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Collect Unit Modal */}
      {isCollectModalOpen && canManageInventory && (
        <Overlay onClose={() => { if (!isSubmitting && !write.retryPending) setIsCollectModalOpen(false); }} labelledBy="window-title-bloodinventorygrid-1">
          <div className="w-full max-w-lg rounded-2xl border border-border bg-card p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-4 border-b border-border">
              <div className="flex items-center gap-2">
                <Droplet className="h-5 w-5 text-rose-500" />
                <h3 id="window-title-bloodinventorygrid-1" className="text-lg font-bold text-card-foreground">{t("bloodBank.collect.modalTitle")}</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsCollectModalOpen(false)}
                disabled={isSubmitting || write.retryPending}
                className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {eligibleDonors.length === 0 && (
              <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs space-y-2">
                <div className="flex items-start gap-2 text-amber-800 dark:text-amber-300 font-semibold">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>
                    No eligible donors are currently available for collection. Register and screen an eligible donor (Weight &ge; 45 kg, Hb &ge; 12.5 g/dL) first.
                  </span>
                </div>
                {onGoToDonors && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsCollectModalOpen(false);
                      onGoToDonors();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-500 transition-colors"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    Go to Donor Registry
                  </button>
                )}
              </div>
            )}

            {error && (
              <div className="mt-4 flex items-center gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive border border-destructive/20">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleCollect} className="mt-4 space-y-4">
              <fieldset disabled={isSubmitting || write.retryPending} className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.unitId")}
                    </label>
                    <input
                      type="text"
                      value={unitNumber}
                      onChange={(e) => setUnitNumber(e.target.value)}
                      placeholder="BAG-2026-001"
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.donor")}
                    </label>
                    <select
                      value={donorId}
                      required
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setDonorId(nextId);
                        const selected = donors.find((d) => d.id === nextId);
                        const group = selected ? formatBloodGroup(selected.blood_group, selected.rh_factor) : "";
                        if (/^(A|B|AB|O)[+-]$/.test(group)) {
                          setBloodGroup(group.slice(0, -1));
                          setRhFactor(group.slice(-1));
                        } else {
                          setBloodGroup("");
                          setRhFactor("");
                        }
                      }}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">{t("bloodBank.collect.selectDonor")}</option>
                      {eligibleDonors.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.donor_number || `DON-${d.id.slice(0, 8).toUpperCase()}`} — {d.full_name} ({formatBloodGroup(d.blood_group, d.rh_factor)})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.aboGroup")}
                    </label>
                    <select
                      value={bloodGroup}
                      required
                      onChange={(e) => setBloodGroup(e.target.value)}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">Select ABO...</option>
                      <option value="A">A</option>
                      <option value="B">B</option>
                      <option value="AB">{t("bloodBank.ui.ab3")}</option>
                      <option value="O">O</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.rhFactor")}
                    </label>
                    <select
                      value={rhFactor}
                      required
                      onChange={(e) => setRhFactor(e.target.value)}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="">Select Rh...</option>
                      <option value="+">{t("bloodBank.collect.rhPositive")}</option>
                      <option value="-">{t("bloodBank.collect.rhNegative")}</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      Component
                    </label>
                    <select
                      value={componentType}
                      onChange={(e) => setComponentType(e.target.value as BloodComponentType)}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      {COMPONENT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.screeningResult")}
                    </label>
                    <select
                      aria-label={t("bloodBank.collect.screeningResult")}
                      value={screening}
                      onChange={(e) => setScreening(e.target.value as ScreeningStatus)}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="pending">{t("bloodBank.screening.pending")}</option>
                      <option value="passed">{t("bloodBank.collect.passedVerified")}</option>
                      <option value="failed">{t("bloodBank.screening.failed")}</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.volumeMl")}
                    </label>
                    <input
                      type="number"
                      min="15"
                      max="1000"
                      value={volumeMl}
                      onChange={(e) => setVolumeMl(parseInt(e.target.value, 10) || 350)}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                      required
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.collectionTime")}
                    </label>
                    <p className="text-xs text-muted-foreground">{t("bloodBank.collect.collectionTimeNote")}</p>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
                      {t("bloodBank.collect.expiryDate")}
                    </label>
                    <input
                      type="date"
                      min={today}
                      value={expiryDate}
                      onChange={(e) => setExpiryDate(e.target.value)}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                      required
                    />
                  </div>
                </div>
              </fieldset>
              <div className="flex items-center justify-end gap-3 pt-4 border-t border-border">
                <button
                  type="button"
                  onClick={() => setIsCollectModalOpen(false)}
                  disabled={isSubmitting || write.retryPending}
                  className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || eligibleDonors.length === 0 || !bloodGroup || !rhFactor}
                  className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  {isSubmitting
                    ? t("bloodBank.collect.storing")
                    : write.retryPending
                      ? t("forms.renderer.retrySave")
                      : t("bloodBank.collect.addToStock")}
                </button>
              </div>
            </form>
          </div>
        </Overlay>
      )}

      {/* TTI Screening / Discard Modal */}
      {screeningUnit && canManageInventory && (
        <Overlay onClose={() => { if (!unitActionBusy) setScreeningUnit(null); }} labelledBy="window-title-bloodinventorygrid-2">
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-border">
              <h3 id="window-title-bloodinventorygrid-2" className="text-base font-bold text-foreground">
                {discardOnlyMode ? "Discard Blood Unit" : "Update TTI Screening"}
              </h3>
              <button
                type="button"
                onClick={() => setScreeningUnit(null)}
                disabled={unitActionBusy}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Bag <span className="font-mono font-bold text-foreground">{screeningUnit.bag_number}</span>{" "}
              ({formatBloodGroup(screeningUnit.blood_group)} • {formatComponentType(screeningUnit.component_type)})
            </p>
            {unitActionError && (
              <div className="mt-3 rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive">
                {unitActionError}
              </div>
            )}
            <form onSubmit={handleSaveUnitUpdate} className="mt-4 space-y-3">
              {!discardOnlyMode && (
                <>
                  <div className="grid grid-cols-2 gap-2.5 text-xs">
                    {[
                      { label: "HIV I & II", val: ttiHiv, set: setTtiHiv },
                      { label: "HBsAg (HBV)", val: ttiHbv, set: setTtiHbv },
                      { label: "Anti-HCV", val: ttiHcv, set: setTtiHcv },
                      { label: "Malaria", val: ttiMalaria, set: setTtiMalaria },
                      { label: "Syphilis (VDRL)", val: ttiSyphilis, set: setTtiSyphilis },
                    ].map((marker) => (
                      <label key={marker.label} className="block">
                        <span className="block text-[11px] font-semibold text-muted-foreground mb-1">{marker.label}</span>
                        <select
                          value={marker.val}
                          onChange={(e) => marker.set(e.target.value)}
                          className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                        >
                          <option value="non_reactive">Non-Reactive</option>
                          <option value="reactive">Reactive</option>
                          <option value="indeterminate">Indeterminate</option>
                        </select>
                      </label>
                    ))}
                    <label className="block">
                      <span className="block text-[11px] font-semibold text-muted-foreground mb-1">Overall Result</span>
                      <select
                        value={targetScreening}
                        onChange={(e) => setTargetScreening(e.target.value as ScreeningStatus)}
                        className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-semibold"
                      >
                        <option value="passed">Passed (Release to Available)</option>
                        <option value="failed">Failed (Discard)</option>
                        <option value="pending">Pending (Keep Quarantined)</option>
                      </select>
                    </label>
                  </div>
                </>
              )}
              {(discardOnlyMode || targetScreening === "failed") && (
                <div>
                  <label className="block text-xs font-semibold text-muted-foreground uppercase mb-1">
                    Discard Reason *
                  </label>
                  <input
                    type="text"
                    required={discardOnlyMode}
                    value={discardReason}
                    onChange={(e) => setDiscardReason(e.target.value)}
                    placeholder="e.g. Expired, haemolysed, reactive TTI, broken seal"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs"
                  />
                </div>
              )}
              <div className="flex justify-end gap-2 pt-3 border-t border-border">
                <button
                  type="button"
                  onClick={() => setScreeningUnit(null)}
                  disabled={unitActionBusy}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={unitActionBusy}
                  className={`rounded-lg px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50 ${
                    discardOnlyMode ? "bg-destructive" : "bg-primary"
                  }`}
                >
                  {unitActionBusy ? "Saving..." : discardOnlyMode ? "Confirm Discard" : "Save Screening"}
                </button>
              </div>
            </form>
          </div>
        </Overlay>
      )}

      {/* Split Components Modal */}
      {splitUnit && canManageInventory && (
        <Overlay onClose={() => { if (!splitBusy) setSplitUnit(null); }} labelledBy="window-title-bloodinventorygrid-3">
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-border">
              <div className="flex items-center gap-2">
                <GitBranch className="h-4 w-4 text-primary" />
                <h3 id="window-title-bloodinventorygrid-3" className="text-base font-bold text-foreground">Separate Whole Blood Components</h3>
              </div>
              <button
                type="button"
                onClick={() => setSplitUnit(null)}
                disabled={splitBusy}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Parent whole blood unit <span className="font-mono font-bold text-foreground">{splitUnit.bag_number}</span>{" "}
              ({splitUnit.volume_ml} mL, {formatBloodGroup(splitUnit.blood_group)}) will be closed after component creation.
            </p>
            {splitError && (
              <div className="mt-3 rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive">
                {splitError}
              </div>
            )}
            <form onSubmit={handleSplitSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl border border-border p-3 space-y-2">
                <p className="font-bold text-foreground">Component 1: Packed RBC (PRBC)</p>
                <div className="grid grid-cols-3 gap-2">
                  <input
                    type="text"
                    required
                    value={splitPrbcBag}
                    onChange={(e) => setSplitPrbcBag(e.target.value)}
                    placeholder="Bag ID"
                    className="rounded-lg border border-input bg-background px-2 py-1.5 font-mono"
                  />
                  <input
                    type="number"
                    min={50}
                    max={450}
                    required
                    value={splitPrbcVol}
                    onChange={(e) => setSplitPrbcVol(parseInt(e.target.value, 10) || 250)}
                    className="rounded-lg border border-input bg-background px-2 py-1.5"
                  />
                  <input
                    type="date"
                    min={today}
                    required
                    value={splitPrbcExp}
                    onChange={(e) => setSplitPrbcExp(e.target.value)}
                    className="rounded-lg border border-input bg-background px-2 py-1.5"
                  />
                </div>
              </div>

              <div className="rounded-xl border border-border p-3 space-y-2">
                <label className="flex items-center gap-2 font-bold text-foreground cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeFfp}
                    onChange={(e) => setIncludeFfp(e.target.checked)}
                  />
                  Component 2: Fresh Frozen Plasma (FFP)
                </label>
                {includeFfp && (
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="text"
                      required
                      value={splitFfpBag}
                      onChange={(e) => setSplitFfpBag(e.target.value)}
                      placeholder="Bag ID"
                      className="rounded-lg border border-input bg-background px-2 py-1.5 font-mono"
                    />
                    <input
                      type="number"
                      min={50}
                      max={400}
                      required
                      value={splitFfpVol}
                      onChange={(e) => setSplitFfpVol(parseInt(e.target.value, 10) || 200)}
                      className="rounded-lg border border-input bg-background px-2 py-1.5"
                    />
                    <input
                      type="date"
                      min={today}
                      required
                      value={splitFfpExp}
                      onChange={(e) => setSplitFfpExp(e.target.value)}
                      className="rounded-lg border border-input bg-background px-2 py-1.5"
                    />
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-border">
                <button
                  type="button"
                  onClick={() => setSplitUnit(null)}
                  disabled={splitBusy}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={splitBusy}
                  className="rounded-lg bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
                >
                  {splitBusy ? "Separating..." : "Create Components"}
                </button>
              </div>
            </form>
          </div>
        </Overlay>
      )}
    </div>
  );
}
