"use client";

import { formatAge } from "@/lib/format-age";
import { useCallback, useEffect, useState } from "react";

import AdmissionForm from "@/features/ipd/components/AdmissionForm";
import DischargeForm from "@/features/ipd/components/DischargeForm";
import AddPatientMovementForm from "@/components/AddPatientMovementForm";
import BedGrid from "@/components/BedGrid";
import { AdmissionChartDrawer } from "@/features/ipd/components/AdmissionChartDrawer";
import { RecentDischarges } from "@/features/ipd/components/RecentDischarges";
import { AdmissionPicker } from "@/features/ipd/components/AdmissionPicker";

import { useAddAdmission, useAddDischarge } from "@/features/ipd/hooks";
import { useAddPatientMovement } from "@/components/AddPatientMovementForm";
import {
  getWards,
  getBeds,
  getActiveAdmissions,
  getDischarges,
  getPendingAdmissions,
  getPendingDischarges,
  cancelClinicalDisposition,
  type Admission,
  type DischargeListItem,
  type PendingAdmissionItem,
  type PendingDischargeItem,
} from "@/features/ipd/api/ipd";
import { toast } from "@/components/ui/toast";
import { formatDateTime, getUserFacingError } from "@/lib/api";

import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";
import { flattenBedGrids, type Bed } from "@/components/BedGrid/BedGrid.types";
import { PageHeading } from "@/components/common/PageHeading";
import { canRoleAccessPath } from "@/lib/auth/routes";
import { useLocale } from "@/lib/i18n";
import { useUserRole } from "@/providers/auth-provider";

type Tab = "dashboard" | "to_admit" | "to_discharge" | "admit" | "transfer" | "discharge";

export default function IpdPage() {
  const { t, locale, localizeField } = useLocale();
  const role = useUserRole();
  const [tab, setTab] = useState<Tab>("dashboard");
  const [admitDispositionId, setAdmitDispositionId] = useState<string | null>(null);

  const [wards, setWards] = useState<Ward[]>([]);
  const [beds, setBeds] = useState<Bed[]>([]);
  const [admissions, setAdmissions] = useState<Admission[]>([]);
  const [discharges, setDischarges] = useState<DischargeListItem[]>([]);
  const [pendingAdmissions, setPendingAdmissions] = useState<PendingAdmissionItem[]>([]);
  const [pendingDischarges, setPendingDischarges] = useState<PendingDischargeItem[]>([]);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [selectedAdmissionId, setSelectedAdmissionId] = useState("");
  const [chartAdmissionId, setChartAdmissionId] = useState<string | null>(null);
  const [selectedWardFilter, setSelectedWardFilter] = useState<string>("all");
  const [loadError, setLoadError] = useState<string | null>(null);
  // Stays until the next step: a toast is gone before a nurse looks up.
  const [done, setDone] = useState<string | null>(null);

  const { submitAdmission, isSubmitting: isAdmitting } = useAddAdmission();
  const { submitDischarge, isSubmitting: isDischarging } = useAddDischarge();
  const { submitPatientMovement, isSubmitting: isTransferring } = useAddPatientMovement();

  const loadData = useCallback(async () => {
    try {
      setLoadError(null);
      const wardsRes = await getWards();
      const [bedGrids, admissionsRes, dischargesRes, pendingRes, pendingDischRes] = await Promise.all([
        Promise.all(wardsRes.map((ward) => getBeds(ward.id))),
        getActiveAdmissions(),
        getDischarges(),
        getPendingAdmissions(),
        getPendingDischarges().catch(() => [] as PendingDischargeItem[]),
      ]);

      setWards(wardsRes);
      setBeds(flattenBedGrids(bedGrids));
      setAdmissions(admissionsRes);
      setDischarges(dischargesRes);
      setPendingAdmissions(pendingRes || []);
      setPendingDischarges(pendingDischRes || []);
    } catch (error) {
      console.error("Unable to load IPD data", error);
      setLoadError(t("ipd.errLoadLive"));
    }
  }, [t]);

  const handleDismissDisposition = async (dispositionId: string) => {
    setDismissingId(dispositionId);
    try {
      await cancelClinicalDisposition(dispositionId, "Dismissed from IPD To-Admit queue");
      toast.success(t("ipd.dismissedSuccess"));
      await loadData();
    } catch (error) {
      toast.error(getUserFacingError(error, t("ipd.dismissFailed")));
    } finally {
      setDismissingId(null);
    }
  };

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedAdmission = admissions.find((a) => a.id === selectedAdmissionId);

  // KPIs per Architecture doc §24 (Reports and MIS): "IPD admissions/
  // discharges/bed occupancy".
  const activeAdmissionsCount = admissions.filter((a) => a.status === "admitted").length;

  const bedStatusCounts = beds.reduce<Record<string, number>>((acc, bed) => {
    acc[bed.status] = (acc[bed.status] ?? 0) + 1;
    return acc;
  }, {});

  const today = new Date().toDateString();
  const dischargesTodayCount = discharges.filter(
    (d) => new Date(d.discharged_at).toDateString() === today
  ).length;

  return (
    <div className="space-y-6 p-6">
      <PageHeading
        titleKey="ipd.title"
        subtitleKey="ipd.subtitle"
        titleClassName="text-3xl font-bold text-primary"
      />

      <div className="flex gap-2 border-b">
        {(
          [
            { id: "dashboard" as const, labelKey: "ipd.dashboard" as const },
            {
              id: "to_admit" as const,
              label: `${t("ipd.toAdmitQueue")} (${pendingAdmissions.length})`,
            },
            {
              id: "to_discharge" as const,
              label: `${t("ipd.toDischargeQueue")} (${pendingDischarges.length})`,
            },
            { id: "admit" as const, labelKey: "ipd.admit" as const },
            { id: "transfer" as const, labelKey: "ipd.wardTransfer" as const },
            { id: "discharge" as const, labelKey: "ipd.discharge" as const },
          ]
        ).map((entry) => (
          <button
            key={entry.id}
            onClick={() => { setDone(null); setTab(entry.id); }}
            className={`px-4 py-2 text-sm font-medium ${
              tab === entry.id
                ? "border-b-2 border-primary text-primary font-bold"
                : "text-muted-foreground hover:text-slate-900"
            }`}
          >
            {"label" in entry ? entry.label : t(entry.labelKey)}
          </button>
        ))}
      </div>

      {done && (
        <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">{done}</p>
      )}

      {loadError && (
        <div className="surface-card border border-destructive p-4 text-sm text-destructive">
          {loadError}
        </div>
      )}

      {/* HD-14: Zero-ward actionable guidance banner */}
      {wards.length === 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50/90 p-5 text-amber-950 shadow-sm">
          <div className="flex items-start gap-4">
            <span className="text-3xl">⚠️</span>
            <div className="flex-1">
              <h3 className="text-base font-bold text-amber-900">
                {t("ipd.noWardsTitle")}
              </h3>
              <p className="mt-1 text-sm text-amber-800">
                {t("ipd.noWardsBody")}
              </p>
              <div className="mt-3">
                {canRoleAccessPath(role, "/admin/beds") ? (
                  <a
                    href="/admin/beds"
                    className="inline-flex items-center rounded-lg bg-amber-700 px-4 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-amber-800 transition"
                  >
                    {t("ipd.configureWards")}
                  </a>
                ) : (
                  <p className="text-xs text-amber-900">{t("ipd.askAdminForWards")}</p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === "dashboard" && (
        <div className="space-y-6">
          {/* KPI Cards */}
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="surface-card p-4">
              <p className="text-sm text-muted-foreground">{t("ipd.kpiActiveAdmissions")}</p>
              <p className="mt-1 text-2xl font-bold text-slate-900">{activeAdmissionsCount}</p>
            </div>

            <div className="surface-card p-4">
              <p className="text-sm text-muted-foreground">{t("ipd.kpiPendingToAdmit")}</p>
              <p className="mt-1 text-2xl font-bold text-blue-700">{pendingAdmissions.length}</p>
            </div>

            <div className="surface-card p-4">
              <p className="text-sm text-muted-foreground">{t("ipd.kpiDischargesToday")}</p>
              <p className="mt-1 text-2xl font-bold text-emerald-700">{dischargesTodayCount}</p>
            </div>
          </div>

          {/* HD-14: Multi-Ward Bed Status Board & Status Legend */}
          <div className="surface-card p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-slate-900">
                  {t("ipd.bedBoardTitle")}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {t("ipd.bedBoardHint")}
                </p>
              </div>

              {/* Status Legend */}
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full bg-emerald-500 ring-2 ring-emerald-200" />
                  <span className="font-medium text-slate-700">{t("ipd.legendVacant", { count: bedStatusCounts["vacant"] ?? 0 })}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full bg-danger ring-2 ring-red-200" />
                  <span className="font-medium text-slate-700">{t("ipd.legendOccupied", { count: bedStatusCounts["occupied"] ?? 0 })}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full bg-amber-500 ring-2 ring-amber-200" />
                  <span className="font-medium text-slate-700">{t("ipd.legendMaintenance", { count: bedStatusCounts["maintenance"] ?? 0 })}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full bg-sky-500 ring-2 ring-sky-200" />
                  <span className="font-medium text-slate-700">{t("ipd.legendCleaning", { count: bedStatusCounts["cleaning"] ?? 0 })}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full bg-purple-500 ring-2 ring-purple-200" />
                  <span className="font-medium text-slate-700">{t("ipd.legendReserved", { count: bedStatusCounts["reserved"] ?? 0 })}</span>
                </div>
              </div>
            </div>

            {/* Ward Filter Tabs */}
            {wards.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-2 border-t">
                <button
                  type="button"
                  onClick={() => setSelectedWardFilter("all")}
                  className={`rounded-lg px-3 py-1 text-xs font-semibold transition ${
                    selectedWardFilter === "all"
                      ? "bg-slate-900 text-white"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                  }`}
                >
                  {t("ipd.allWards", { count: beds.length })}
                </button>
                {wards.map((ward) => {
                  const wardBeds = beds.filter((b) => b.ward_id === ward.id);
                  return (
                    <button
                      key={ward.id}
                      type="button"
                      onClick={() => setSelectedWardFilter(ward.id)}
                      className={`rounded-lg px-3 py-1 text-xs font-semibold transition ${
                        selectedWardFilter === ward.id
                          ? "bg-slate-900 text-white"
                          : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                      }`}
                    >
                      {localizeField(ward.name, ward.name_hi)} ({wardBeds.length})
                    </button>
                  );
                })}
              </div>
            )}

            {/* Render BedGrid */}
            <BedGrid
              wardNames={
                selectedWardFilter === "all"
                  ? Object.fromEntries(wards.map((ward) => [ward.id, localizeField(ward.name, ward.name_hi)]))
                  : undefined
              }
              beds={
                selectedWardFilter === "all"
                  ? beds
                  : beds.filter((b) => b.ward_id === selectedWardFilter)
              }
              onBedClick={(bed) => {
                if (bed.occupant?.admission_id) {
                  setChartAdmissionId(bed.occupant.admission_id);
                }
              }}
            />
          </div>
        </div>
      )}

      {/* HD-13: To Admit Queue Tab */}
      {tab === "to_admit" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xl font-bold text-slate-900">
                {t("ipd.toAdmitTitle")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("ipd.toAdmitSubtitle")}
              </p>
            </div>
            <span className="rounded-full bg-blue-100 px-3 py-1 text-xs font-bold text-blue-800">
              {t("ipd.pendingCount", { count: pendingAdmissions.length })}
            </span>
          </div>

          {pendingAdmissions.length === 0 ? (
            <div className="surface-card p-10 text-center">
              <p className="text-base font-semibold text-slate-700">{t("ipd.noPendingAdmissionsTitle")}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t("ipd.noPendingAdmissionsBody")}
              </p>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {pendingAdmissions.map((item) => {
                const isEmergency = item.priority === "emergency";
                const isUrgent = item.priority === "urgent";

                return (
                  <div
                    key={item.disposition_id}
                    className="surface-card flex flex-col justify-between p-4 border rounded-xl shadow-sm hover:shadow-md transition"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="font-bold text-base text-slate-900">
                            {item.patient_name}
                          </h3>
                          <p className="text-xs text-slate-500">
                            {item.patient_uhid} · {item.patient_sex || ""} · {formatAge(item.patient_age)}
                            {item.visit_number ? ` · ${item.visit_number}` : ""}
                          </p>
                        </div>
                        <span
                          className={`rounded px-2 py-0.5 text-xs font-bold uppercase ${
                            isEmergency
                              ? "bg-red-100 text-red-700 animate-pulse ring-1 ring-red-300"
                              : isUrgent
                              ? "bg-amber-100 text-amber-800"
                              : "bg-blue-100 text-blue-800"
                          }`}
                        >
                          {item.priority}
                        </span>
                      </div>

                      <div className="mt-3 space-y-1.5 text-xs">
                        {item.recommended_ward_name && (
                          <p className="text-slate-700">
                            <strong className="text-slate-900">{t("ipd.recommendedWard")}:</strong>{" "}
                            {localizeField(item.recommended_ward_name, item.recommended_ward_name_hi)}
                          </p>
                        )}
                        {item.recommended_department_name && (
                          <p className="text-slate-700">
                            <strong className="text-slate-900">{t("receptionist.department")}:</strong>{" "}
                            {localizeField(item.recommended_department_name, item.recommended_department_name_hi)}
                          </p>
                        )}
                        {item.doctor_name && (
                          <p className="text-slate-700">
                            <strong className="text-slate-900">{t("ipd.doctorLabel")}:</strong> {item.doctor_name}
                          </p>
                        )}
                        {item.reason && (
                          <div className="mt-2 rounded bg-slate-50 p-2 text-slate-700 border border-slate-200/60">
                            <strong className="text-slate-900">{t("ipd.indication")}:</strong> {item.reason}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="mt-4 pt-3 border-t flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400">
                        {t("ipd.orderedAt", { time: formatDateTime(item.created_at, undefined, locale) })}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={dismissingId === item.disposition_id}
                          onClick={() => void handleDismissDisposition(item.disposition_id)}
                          className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 transition"
                        >
                          {t("ipd.dismissOrder")}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setAdmitDispositionId(item.disposition_id);
                            setTab("admit");
                          }}
                          className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700 transition"
                        >
                          {t("ipd.admitToBed")}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* To Discharge Queue Tab */}
      {tab === "to_discharge" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xl font-bold text-slate-900">{t("ipd.toDischargeQueue")}</h2>
              <p className="text-sm text-muted-foreground">{t("ipd.toDischargeSubtitle")}</p>
            </div>
            <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800">
              {t("ipd.pendingCount", { count: pendingDischarges.length })}
            </span>
          </div>

          {pendingDischarges.length === 0 ? (
            <div className="surface-card p-10 text-center">
              <p className="text-base font-semibold text-slate-700">{t("ipd.noPendingDischargesTitle")}</p>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {pendingDischarges.map((item) => (
                <div
                  key={item.admission_id}
                  className="surface-card flex flex-col justify-between p-4 border rounded-xl shadow-sm"
                >
                  <div>
                    <h3 className="font-bold text-base text-slate-900">{item.patient_name}</h3>
                    <p className="text-xs text-slate-500">
                      {item.patient_uhid} · {localizeField(item.ward_name, item.ward_name_hi ?? null)} {t("ipd.bedShort")} {item.bed_number}
                    </p>
                    {item.disposition_type === "transfer" && (
                      <p className="mt-2 text-xs font-semibold text-amber-800">{t("ipd.dispositionTransfer")}</p>
                    )}
                    {item.recommended_by_name && (
                      <p className="mt-2 text-xs text-slate-700">
                        <strong className="text-slate-900">{t("ipd.doctorLabel")}:</strong> {item.recommended_by_name}
                      </p>
                    )}
                    {item.reason && (
                      <div className="mt-2 rounded bg-slate-50 p-2 text-xs text-slate-700 border border-slate-200/60">
                        {item.reason}
                      </div>
                    )}
                  </div>
                  <div className="mt-4 pt-3 border-t flex items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-400">
                      {t("ipd.orderedAt", { time: formatDateTime(item.created_at, undefined, locale) })}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedAdmissionId(item.admission_id);
                        setTab("discharge");
                      }}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 transition"
                    >
                      {t("ipd.proceedDischarge")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "admit" && (
        <AdmissionForm
          key={admitDispositionId ?? "manual"}
          initialDispositionId={admitDispositionId}
          wards={wards}
          beds={beds}
          isSubmitting={isAdmitting}
          onSubmit={async (data) => {
            const res = await submitAdmission(data);
            if (res.ok) {
              setAdmitDispositionId(null);
              setDone(t("ipd.doneAdmitted"));
              await loadData();
            }
            return res;
          }}
        />
      )}

      {(tab === "transfer" || tab === "discharge") && (
        <div className="space-y-4">
          <AdmissionPicker
            admissions={admissions}
            selectedId={selectedAdmissionId}
            onSelect={setSelectedAdmissionId}
          />

          {selectedAdmission && tab === "transfer" && (
            <div className="space-y-3">
            <AddPatientMovementForm
              key={selectedAdmission.id}
              admissionId={selectedAdmission.id}
              patient={{ ageYears: selectedAdmission.patient_age, sex: selectedAdmission.patient_sex }}
              wards={wards}
              beds={beds}
              isSubmitting={isTransferring}
              onReset={() => setSelectedAdmissionId("")}
              onSubmit={async (data) => {
                const ok = await submitPatientMovement(data);
                if (ok) {
                  setSelectedAdmissionId("");
                  await loadData();
                }
                return ok;
              }}
            />
            </div>
          )}

          {selectedAdmission && tab === "discharge" && (
            <DischargeForm
              key={selectedAdmission.id}
              admissionId={selectedAdmission.id}
              isSubmitting={isDischarging}
              onReset={() => setSelectedAdmissionId("")}
              onSubmit={async (data) => {
                const outcome = await submitDischarge(data);
                if (outcome.ok) {
                  setDone(t("ipd.doneDischarged", { name: selectedAdmission.patient_name ?? t("common.patient") }));
                  setSelectedAdmissionId("");
                  await loadData();
                }
                return outcome;
              }}
            />
          )}

          {!selectedAdmission && tab === "discharge" && <RecentDischarges discharges={discharges} />}
        </div>
      )}

      {/* HD-15: Admission Chart Drawer */}
      <AdmissionChartDrawer
        admissionId={chartAdmissionId}
        open={Boolean(chartAdmissionId)}
        onClose={() => setChartAdmissionId(null)}
      />
    </div>
  );
}
