"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import AddPatientMovementForm from "@/components/AddPatientMovementForm";
import { useAddPatientMovement } from "@/components/AddPatientMovementForm/useAddPatientMovement";
import BedGrid from "@/components/BedGrid";
import { flattenBedGrids, type Bed } from "@/components/BedGrid/BedGrid.types";
import EMARTable from "@/components/tables/EMARTable";
import type { MedicationRecord } from "@/components/tables/EMARTable/EMARTable.types";
import VitalsTimeline, { VitalsChart } from "@/components/VitalsTimeline";
import type { VitalRecord } from "@/components/VitalsTimeline/VitalsTimeline.types";
import type {
  Discharge,
  DischargeSummary,
} from "@/features/ipd/api/ipd";
import {
  getActiveAdmissions,
  getBeds,
  getDischarges,
  getWards,
} from "@/features/ipd/api/ipd";
import AddIntakeOutputForm from "@/features/nurse/components/AddIntakeOutputForm";
import IntakeOutput from "@/features/nurse/components/IntakeOutput";
import AddVitalsForm from "@/features/nurse/components/AddVitalsForm";
import AddHandoverForm from "@/features/nurse/components/AddHandoverForm";
import HandoverNotes from "@/features/nurse/components/HandoverNotes";
import type { HandoverNote } from "@/features/nurse/components/HandoverNotes/HandoverNotes.types";
import type { HandoverRecipientOption } from "@/features/nurse/types";
import IncidentReportForm from "@/features/nurse/components/IncidentReportForm";
import { PageHeading } from "@/components/common/PageHeading";
import { IncidentListPanel } from "@/features/nurse/components/IncidentListPanel";
import TaskQueue, { type Order } from "@/features/nurse/components/TaskQueue";
import WardSelector from "@/features/nurse/components/WardSelector";
import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";
import { useAddIntakeOutput } from "@/features/nurse/hooks/useAddIntakeOutput";
import { useAddVitals } from "@/features/nurse/hooks/useAddVitals";
import { useIncidents } from "@/features/nurse/hooks/useIncidents";
import {
  acceptNursingTask,
  completeNursingTask,
  getAdmissionFluidBalance,
  getAdmissionMedicationAdministrations,
  getAdmissionSummary,
  getNursingTasks,
  getAdmissionHandoverNotes,
  addHandover,
  listHandoverCandidates,
  getPatientVitals,
  type FluidBalance,
  type NursingTask,
} from "@/features/nurse/api/nursing";
import { ApiError, formatDateTime, getUserFacingError } from "@/lib/api";
import { toast } from "@/components/ui/toast";
import { PatientAllergyBanner } from "@/features/doctor/components/PatientAllergyBanner";
import { useLocale } from "@/lib/i18n";

type PatientAction = "vitals" | "fluid" | "transfer" | "incident" | "handover";
type TaskDateRange = "today" | "7d" | "30d" | "all";

const TASK_PAGE_SIZE = 50;

function istDateString(offsetDays = 0): string {
  const date = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(date);
}

/** The most older orders counted; past that the screen says "200+". */
const OLDER_LIMIT = 200;

function dayBefore(isoDate: string): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

function isoToIstDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(parsed);
}

function toOrder(task: NursingTask): Order {
  return {
    id: task.id,
    encounter_id: task.encounter_id,
    patient_id: task.patient_id,
    order_type: task.order_type,
    priority: task.priority,
    status: task.status,
    ordered_at: task.ordered_at,
    accepted_at: task.accepted_at,
    accepted_by: task.accepted_by,
    completed_at: task.completed_at,
    completed_by: task.completed_by,
    completion_note: task.completion_note,
    order_number: task.order_number ?? undefined,
    patient_name: task.patient_name,
    patient_uhid: task.patient_uhid,
    patient_age_years: task.patient_age_years,
    patient_sex: task.patient_sex,
    ward_id: task.ward_id,
    ward_name: task.ward_name,
    bed_number: task.bed_number,
  };
}

function Metric({ label, value, detail }: { label: string; value: number; detail: string }) {
  return (
    <div className="surface-card p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      <p className="mt-1 text-xs text-muted-foreground">{detail}</p>
    </div>
  );
}

export default function Page() {
  const { t, localizeField } = useLocale();
  // `null` means "not loaded yet", which is NOT the same as "loaded, and
  // there are none" (#488). While this was `Ward[]` starting at `[]`, the two
  // were indistinguishable and the panel rendered "Loading wards…" forever on
  // a perfectly successful 200 that happened to return an empty list — the
  // exact symptom reported, with the request succeeding every time.
  const [wards, setWards] = useState<Ward[] | null>(null);
  const [allBeds, setAllBeds] = useState<Bed[]>([]);
  const [selectedWard, setSelectedWard] = useState("");
  const [selectedBedId, setSelectedBedId] = useState<string | null>(null);
  const [discharges, setDischarges] = useState<Discharge[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [taskRange, setTaskRange] = useState<TaskDateRange>("all");
  /** Open orders placed before the chosen period. A period filter must never
   * make waiting work look done (bug sheet, 29 Dec 2026). */
  const [olderOpen, setOlderOpen] = useState(0);
  const [patientOrders, setPatientOrders] = useState<Order[]>([]);
  const [taskPage, setTaskPage] = useState(0);
  const [taskQueueStatus, setTaskQueueStatus] = useState<
    "loading" | "connected" | "error"
  >("loading");
  const [loadError, setLoadError] = useState<string | null>(null);

  const [vitals, setVitals] = useState<VitalRecord[]>([]);
  const [handovers, setHandovers] = useState<HandoverNote[]>([]);
  // null until read. An empty list and a failed read are said differently.
  const [handoverCandidates, setHandoverCandidates] = useState<HandoverRecipientOption[] | null>(null);
  const [handoverCandidatesFailed, setHandoverCandidatesFailed] = useState(false);
  const [fluidBalance, setFluidBalance] = useState<FluidBalance | null>(null);
  const [medications, setMedications] = useState<MedicationRecord[]>([]);
  const [summary, setSummary] = useState<DischargeSummary | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Several forms can be open at once: opening the handover used to close a
  // half-filled fluid entry and lose what the nurse had typed.
  const [openActions, setOpenActions] = useState<PatientAction[]>([]);
  const toggleAction = (action: PatientAction) =>
    setOpenActions((open) => (open.includes(action) ? open.filter((a) => a !== action) : [...open, action]));
  const closeAction = (action: PatientAction) => setOpenActions((open) => open.filter((a) => a !== action));

  const { submitVitals, isSubmitting: isSubmittingVitals } = useAddVitals();
  const { submitIntakeOutput, isSubmitting: isSubmittingFluid } = useAddIntakeOutput();
  const { submitPatientMovement, isSubmitting: isSubmittingTransfer } =
    useAddPatientMovement();

  const selectedPatientId = useMemo(
    () =>
      allBeds.find((bed) => bed.bed_id === selectedBedId)?.occupant?.patient_id ?? null,
    [allBeds, selectedBedId],
  );
  const {
    incidents,
    loading: incidentsLoading,
    error: incidentsError,
    refresh: refreshIncidents,
  } = useIncidents(selectedPatientId);

  // A slow list for the last ward must not replace the one now chosen.
  const taskRequest = useRef(0);
  const loadTasks = useCallback(
    async (wardId: string, range: TaskDateRange, page: number) => {
      const request = ++taskRequest.current;
      setTaskQueueStatus("loading");
      try {
        const today = istDateString(0);
        const dateFrom =
          range === "today"
            ? today
            : range === "7d"
              ? istDateString(-6)
              : range === "30d"
                ? istDateString(-29)
                : undefined;
        const dateTo = range === "all" ? undefined : today;
        const ward = wardId || undefined;
        const [taskRows, olderRows] = await Promise.all([
          getNursingTasks({ wardId: ward, dateFrom, dateTo, limit: TASK_PAGE_SIZE, offset: page * TASK_PAGE_SIZE }),
          dateFrom ? getNursingTasks({ wardId: ward, dateTo: dayBefore(dateFrom), limit: OLDER_LIMIT }) : [],
        ]);
        if (request !== taskRequest.current) return;
        setOrders(taskRows.map(toOrder));
        setOlderOpen(olderRows.length);
        setTaskQueueStatus("connected");
      } catch (reason) {
        if (request !== taskRequest.current) return;
        console.error("Unable to load nursing tasks", reason);
        setTaskQueueStatus("error");
      }
    },
    [],
  );

  const loadBase = useCallback(async () => {
    setLoadError(null);
    try {
      const wardRows = await getWards();
      const [bedGrids, admissionRows, dischargeRows] = await Promise.all([
        Promise.all(wardRows.map((ward) => getBeds(ward.id))),
        getActiveAdmissions(),
        getDischarges(),
      ]);
      void admissionRows;
      setWards(wardRows);
      setAllBeds(flattenBedGrids(bedGrids));
      setDischarges(dischargeRows);
      setSelectedWard((current) =>
        wardRows.some((ward) => ward.id === current) ? current : (wardRows[0]?.id ?? ""),
      );
    } catch (reason) {
      console.error("Unable to load live ward data", reason);
      setLoadError(t("nurse.ward.loadLiveError"));
      setTaskQueueStatus("error");
    }
  }, [t]);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  // The IPD chart links here for a patient whose vitals are missing. Followed
  // once, so a later refresh does not pull the nurse back to that patient.
  const linkedAdmission = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (linkedAdmission.current === undefined) {
      linkedAdmission.current = new URLSearchParams(window.location.search).get("admission");
    }
    if (!linkedAdmission.current || allBeds.length === 0) return;
    const bed = allBeds.find((candidate) => candidate.occupant?.admission_id === linkedAdmission.current);
    linkedAdmission.current = null;
    if (!bed) return;
    setSelectedWard(bed.ward_id ?? "");
    setSelectedBedId(bed.bed_id);
    setOpenActions(["vitals"]);
  }, [allBeds]);

  useEffect(() => {
    if (wards === null) return;
    void loadTasks(selectedWard, taskRange, taskPage);
  }, [wards, selectedWard, taskRange, taskPage, loadTasks]);

  const selectedBed = useMemo(
    () => allBeds.find((bed) => bed.bed_id === selectedBedId) ?? null,
    [allBeds, selectedBedId],
  );
  const occupant = selectedBed?.occupant ?? null;
  const wardBeds = allBeds.filter((bed) => bed.ward_id === selectedWard);

  const loadHandoverCandidates = useCallback(async () => {
    setHandoverCandidatesFailed(false);
    try {
      setHandoverCandidates(await listHandoverCandidates(""));
    } catch (reason) {
      console.error("Unable to load the nurses to hand over to", reason);
      setHandoverCandidates(null);
      setHandoverCandidatesFailed(true);
    }
  }, []);

  const loadPatientDetail = useCallback(async (bed: Bed | null) => {
    if (!bed?.occupant) {
      setVitals([]);
      setFluidBalance(null);
      setMedications([]);
      setSummary(null);
      setHandovers([]);
      setPatientOrders([]);
      setDetailError(null);
      return;
    }
    setDetailLoading(true);
    setDetailError(null);
    const [vitalsResult, fluidResult, emarResult, summaryResult, handoverResult, ordersResult] =
      await Promise.allSettled([
        getPatientVitals(bed.occupant.patient_id),
        getAdmissionFluidBalance(bed.occupant.admission_id),
        getAdmissionMedicationAdministrations(bed.occupant.admission_id),
        getAdmissionSummary(bed.occupant.admission_id),
        getAdmissionHandoverNotes(bed.occupant.admission_id),
        // Their own read: taken from the ward's list, an order on another page
        // or outside the chosen period was missing here.
        getNursingTasks({ patientId: bed.occupant.patient_id, limit: OLDER_LIMIT }),
      ]);
    setVitals(vitalsResult.status === "fulfilled" ? vitalsResult.value : []);
    setFluidBalance(fluidResult.status === "fulfilled" ? fluidResult.value : null);
    setMedications(emarResult.status === "fulfilled" ? emarResult.value : []);
    setSummary(summaryResult.status === "fulfilled" ? summaryResult.value : null);
    setHandovers(handoverResult.status === "fulfilled" ? handoverResult.value : []);
    setPatientOrders(ordersResult.status === "fulfilled" ? ordersResult.value.map(toOrder) : []);
    // Loaded here rather than on mount, so it is read once a patient is open.
    void loadHandoverCandidates();
    if (
      [vitalsResult, fluidResult, emarResult, summaryResult, handoverResult, ordersResult].some(
        (entry) => entry.status === "rejected",
      )
    ) {
      setDetailError(t("nurse.ward.panelsLoadError"));
    }
    setDetailLoading(false);
  }, [t, loadHandoverCandidates]);

  useEffect(() => {
    void loadPatientDetail(selectedBed);
  }, [loadPatientDetail, selectedBed]);

  function changeWard(wardId: string) {
    setSelectedWard(wardId);
    setSelectedBedId(null);
    setOpenActions([]);
    setTaskPage(0);
  }

  function selectBed(bed: Bed) {
    setSelectedBedId(bed.bed_id);
    setOpenActions([]);
  }

  /** The same order can be in the ward's list and in the open patient's. */
  function replaceOrder(task: NursingTask) {
    const swap = (current: Order[]) => current.map((order) => (order.id === task.id ? toOrder(task) : order));
    setOrders(swap);
    setPatientOrders(swap);
  }

  async function acceptOrder(orderId: string) {
    try {
      const accepted = await acceptNursingTask(orderId);
      replaceOrder(accepted);
      toast.success(t("nurse.taskAccepted"));
    } catch (reason) {
      console.error("Unable to accept nursing task", reason);
      toast.error(getUserFacingError(reason, t("nurse.taskAcceptFailed")));
    }
  }

  async function checkOff(orderId: string) {
    try {
      const completed = await completeNursingTask(orderId);
      replaceOrder(completed);
      toast.success(t("nurse.taskCompleted"));
    } catch (reason) {
      console.error("Unable to complete nursing task", reason);
      toast.error(getUserFacingError(reason, t("nurse.taskCompleteFailed")));
    }
  }

  const todayIst = istDateString(0);
  const dischargesToday = discharges.filter(
    (discharge) => isoToIstDate(discharge.discharged_at) === todayIst,
  ).length;
  const occupiedCount = wardBeds.filter((bed) => bed.status === "occupied").length;
  const reservedCount = wardBeds.filter((bed) => bed.status === "reserved").length;
  const vacantCount = wardBeds.filter((bed) => bed.status === "vacant").length;
  const cleaningCount = wardBeds.filter((bed) => bed.status === "cleaning").length;
  const maintenanceCount = wardBeds.filter((bed) => bed.status === "maintenance").length;
  const wardName = (wardId: string | null) => {
    const ward = (wards ?? []).find((w) => w.id === wardId);
    if (!ward) return wardId ? wardId.slice(0, 8) : "—";
    return localizeField(ward.name, ward.name_hi);
  };
  const bedName = (bedId: string | null) =>
    allBeds.find((bed) => bed.bed_id === bedId)?.bed_number ?? (bedId ? bedId.slice(0, 8) : "—");

  return (
    <main className="mx-auto max-w-screen-2xl space-y-8 px-6 py-8">
      <section className="flex flex-wrap items-start justify-between gap-4">
        <PageHeading
          titleKey="nurse.wardDashboardTitle"
          subtitleKey="nurse.wardDashboardSubtitle"
          titleClassName="text-3xl font-bold text-primary"
        />
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            className="rounded-md border border-border px-3 py-2 text-sm"
            onClick={() => toggleAction("incident")}
          >
            {t("nurse.reportIncident")}
          </button>
          <button type="button" onClick={() => void loadBase()} className="text-sm underline">
            {t("nurse.refreshWard")}
          </button>
        </div>
      </section>

      {loadError ? (
        <p role="alert" className="rounded-md bg-danger-muted p-4 text-sm text-danger">
          {loadError}
        </p>
      ) : null}

      {openActions.includes("incident") && !occupant ? (
        <IncidentReportForm
          wardId={selectedWard || undefined}
          onSuccess={() => closeAction("incident")}
        />
      ) : null}

      {wards === null ? (
        <div className="surface-card p-6 text-sm text-muted-foreground">{t("nurse.loadingWards")}</div>
      ) : wards.length > 0 ? (
        <WardSelector wards={wards} selectedWard={selectedWard} onChange={changeWard} />
      ) : (
        // Phrased like the other empty states on this screen ("No beds
        // available", "No pending orders") so a ward-less facility reads as a
        // fact about the data rather than a page that never finished.
        <div className="surface-card p-6 text-sm text-muted-foreground">
          {t("nurse.noWardsFound")}
        </div>
      )}

      <section className="grid gap-4 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6">
        <Metric
          label={t("nurse.metricTotalBeds")}
          value={wardBeds.length}
          detail={reservedCount > 0 ? t("nurse.metricReserved", { count: reservedCount }) : t("nurse.metricInWard")}
        />
        <Metric
          label={t("nurse.metricOccupiedBeds")}
          value={occupiedCount}
          detail={t("nurse.metricOccupiedDetail")}
        />
        <Metric
          label={t("nurse.metricVacantBeds")}
          value={vacantCount}
          detail={t("nurse.metricVacantDetail")}
        />
        <Metric
          label={t("nurse.metricCleaning")}
          value={cleaningCount}
          detail={t("nurse.metricCleaningDetail")}
        />
        <Metric
          label={t("nurse.metricOutOfService")}
          value={maintenanceCount}
          detail={t("nurse.metricOutOfServiceDetail")}
        />
        <Metric
          label={t("nurse.metricDischargesToday")}
          value={dischargesToday}
          detail={t("nurse.metricDischargesDetail")}
        />
      </section>

      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold">{t("nurse.pendingOrdersTitle")}</h2>
            <p className="text-sm text-muted-foreground">{t("nurse.pendingOrdersSubtitle")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { value: "all", label: t("nurse.taskRange.all") },
                { value: "today", label: t("common.today") },
                { value: "7d", label: t("nurse.taskRange.days", { count: 7 }) },
                { value: "30d", label: t("nurse.taskRange.days", { count: 30 }) },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={taskRange === opt.value}
                onClick={() => {
                  setTaskRange(opt.value);
                  setTaskPage(0);
                }}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                  taskRange === opt.value
                    ? "border-primary bg-primary text-white"
                    : "border-border bg-background text-foreground hover:bg-muted"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <p
          data-testid="nursing-api-status"
          data-status={taskQueueStatus}
          className={taskQueueStatus === "error" ? "text-sm text-danger" : "sr-only"}
        >
          {taskQueueStatus === "error" ? t("nurse.taskQueueError") : taskQueueStatus === "connected" ? t("nurse.taskQueueReady") : t("common.loading")}
        </p>
        {olderOpen > 0 ? (
          <p role="status" className="flex flex-wrap items-center gap-2 rounded-md bg-warning-muted px-4 py-3 text-sm text-warning">
            {t("nurse.taskOlderOpen", { count: olderOpen >= OLDER_LIMIT ? `${OLDER_LIMIT}+` : String(olderOpen) })}
            <button
              type="button"
              className="font-semibold underline"
              onClick={() => { setTaskRange("all"); setTaskPage(0); }}
            >
              {t("nurse.taskShowAll")}
            </button>
          </p>
        ) : null}
        {/* While loading or after a failed read an empty list says nothing. */}
        {orders.length > 0 || taskQueueStatus === "connected" ? (
          <TaskQueue
            orders={orders}
            onAccept={acceptOrder}
            onCheckOff={checkOff}
            emptyText={olderOpen > 0 ? t("nurse.taskNoneInPeriod") : undefined}
          />
        ) : taskQueueStatus === "loading" ? (
          <p className="surface-card p-6 text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : null}
        {(taskPage > 0 || orders.length >= TASK_PAGE_SIZE) && (
          <div className="flex items-center justify-end gap-2 text-xs">
            <button
              type="button"
              disabled={taskPage === 0}
              onClick={() => setTaskPage((p) => Math.max(0, p - 1))}
              className="rounded-md border border-border px-2.5 py-1 disabled:opacity-40 hover:bg-muted"
            >
              {t("common.previous")}
            </button>
            <span className="text-muted-foreground">{t("nurse.taskPage", { page: taskPage + 1 })}</span>
            <button
              type="button"
              disabled={orders.length < TASK_PAGE_SIZE}
              onClick={() => setTaskPage((p) => p + 1)}
              className="rounded-md border border-border px-2.5 py-1 disabled:opacity-40 hover:bg-muted"
            >
              {t("common.next")}
            </button>
          </div>
        )}
      </section>

      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold">{t("nurse.wardOverviewTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("nurse.wardOverviewSubtitle")}</p>
        </div>
        <BedGrid beds={wardBeds} selectedBedId={selectedBedId} onBedClick={selectBed} />
      </section>

      {!selectedBed ? (
        <section className="surface-card p-6 text-sm text-muted-foreground">
          {t("nurse.selectBedPrompt")}
        </section>
      ) : !occupant ? (
        <section className="surface-card p-6 text-sm text-muted-foreground">
          {t("nurse.bedNoOccupant", { bed: selectedBed.bed_number })}
        </section>
      ) : (
        <>
          <section className="surface-card space-y-3 p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-semibold">{occupant.patient_name ?? t("nurse.ward.unnamedPatient")}</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t("nurse.ward.patientMeta", {
                    uhid: occupant.uhid ?? occupant.patient_id,
                    bed: selectedBed.bed_number,
                  })}
                </p>
              </div>
              <span className="rounded-full bg-info-muted px-3 py-1 text-sm text-info">
                {t("nurse.ward.admittedBadge", { date: formatDateTime(occupant.admitted_at) })}
              </span>
            </div>
            {/* Before anything is given or recorded, not only in the IPD chart. */}
            <PatientAllergyBanner key={occupant.patient_id} patientId={occupant.patient_id} />
          </section>

          {detailLoading ? (
            <p className="text-sm text-muted-foreground">{t("nurse.ward.loadingPatientChart")}</p>
          ) : null}
          {detailError ? (
            <p role="alert" className="rounded-md bg-danger-muted p-4 text-sm text-danger">
              {detailError}
            </p>
          ) : null}

          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{t("nurse.ward.sectionVitalsTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("nurse.ward.sectionVitalsSubtitle")}</p>
              </div>
              <button
                type="button"
                className="rounded-md border border-border px-3 py-2 text-sm"
                onClick={() => toggleAction("vitals")}
              >
                {t("nurse.ward.recordVitals")}
              </button>
            </div>
            {openActions.includes("vitals") ? (
              <AddVitalsForm
                patientId={occupant.patient_id}
                admissionId={occupant.admission_id}
                age={{ days: occupant.patient_age_days, years: occupant.patient_age }}
                isSubmitting={isSubmittingVitals}
                onSubmit={async (data) => {
                  const ok = await submitVitals(data);
                  if (ok) {
                    setVitals(await getPatientVitals(occupant.patient_id));
                    closeAction("vitals");
                  }
                  return ok;
                }}
              />
            ) : null}
            <VitalsTimeline records={vitals} />
            <VitalsChart records={vitals} />
          </section>

          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{t("nurse.ward.sectionFluidTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("nurse.ward.sectionFluidSubtitle")}</p>
              </div>
              <button
                type="button"
                className="rounded-md border border-border px-3 py-2 text-sm"
                onClick={() => toggleAction("fluid")}
              >
                {t("nurse.ward.addIntakeOutput")}
              </button>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Metric label={t("nurse.ward.fluidIntake")} value={fluidBalance?.total_intake_ml ?? 0} detail={t("nurse.ward.fluidMl")} />
              <Metric label={t("nurse.ward.fluidOutput")} value={fluidBalance?.total_output_ml ?? 0} detail={t("nurse.ward.fluidMl")} />
              <Metric label={t("nurse.ward.fluidNet")} value={fluidBalance?.net_ml ?? 0} detail={t("nurse.ward.fluidMl")} />
            </div>
            {openActions.includes("fluid") ? (
              <AddIntakeOutputForm
                admissionId={occupant.admission_id}
                admittedAt={occupant.admitted_at}
                isSubmitting={isSubmittingFluid}
                onSubmit={async (data) => {
                  const ok = await submitIntakeOutput(data);
                  if (ok) {
                    setFluidBalance(await getAdmissionFluidBalance(occupant.admission_id));
                    closeAction("fluid");
                  }
                  return ok;
                }}
              />
            ) : null}
            {fluidBalance ? <IntakeOutput key={occupant.admission_id} entries={fluidBalance.entries} /> : null}
          </section>

          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{t("nurse.ward.sectionEmarTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("nurse.ward.sectionEmarSubtitle")}</p>
              </div>
              <Link
                href={`/nurse/emar?admission_id=${encodeURIComponent(occupant.admission_id)}`}
                className="text-sm underline"
              >
                {t("nurse.ward.openFullEmar")}
              </Link>
            </div>
            <EMARTable medications={medications} />
          </section>

          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{t("nurse.ward.sectionHandoverTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("nurse.ward.sectionHandoverSubtitle")}</p>
              </div>
              <button
                type="button"
                className="rounded-md border border-border px-3 py-2 text-sm"
                onClick={() => toggleAction("handover")}
              >
                {t("nurse.ward.recordHandover")}
              </button>
            </div>
            {openActions.includes("handover") ? (
              <AddHandoverForm
                admissionId={occupant.admission_id}
                recipientOptions={handoverCandidates}
                recipientsFailed={handoverCandidatesFailed}
                onRetryRecipients={() => void loadHandoverCandidates()}
                onSubmit={async (data) => {
                  try {
                    await addHandover(data);
                    toast.success(t("nurse.toastHandoverSaved"));
                    setHandovers(await getAdmissionHandoverNotes(occupant.admission_id));
                    closeAction("handover");
                    return true;
                  } catch (reason) {
                    // A toast, not the page's own alert: that one stands above
                    // the vitals, out of sight of the button just pressed.
                    toast.error(getUserFacingError(reason, t("nurse.ward.handoverFailed")));
                    return false;
                  }
                }}
              />
            ) : null}
            <HandoverNotes admissionId={occupant.admission_id} notes={handovers} />
          </section>

          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{t("nurse.ward.sectionMovementTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("nurse.ward.sectionMovementSubtitle")}</p>
              </div>
              <button
                type="button"
                className="rounded-md border border-border px-3 py-2 text-sm"
                onClick={() => toggleAction("transfer")}
              >
                {t("nurse.ward.transferPatient")}
              </button>
            </div>
            {openActions.includes("transfer") ? (
              <AddPatientMovementForm
                admissionId={occupant.admission_id}
                patient={{ ageYears: occupant.patient_age, sex: occupant.patient_sex }}
                wards={wards ?? []}
                beds={allBeds}
                isSubmitting={isSubmittingTransfer}
                onSubmit={async (data) => {
                  const ok = await submitPatientMovement(data);
                  if (ok) {
                    setSelectedBedId(null);
                    closeAction("transfer");
                    await loadBase();
                  }
                  return ok;
                }}
              />
            ) : null}
            <div className="surface-card p-5">
              {summary?.movements.length ? (
                <ol className="space-y-3 text-sm">
                  {summary.movements.map((movement) => (
                    <li key={movement.id} className="border-b border-border pb-3 last:border-none last:pb-0">
                      <strong>
                        {t("nurse.ward.movementBedLine", {
                          ward: wardName(movement.to_ward_id),
                          bed: bedName(movement.to_bed_id),
                        })}
                      </strong>
                      <span className="ml-2 text-muted-foreground">{formatDateTime(movement.moved_at)}</span>
                      {movement.from_ward_id ? (
                        <span className="mt-1 block text-muted-foreground">
                          {t("nurse.ward.movementFromLine", {
                            ward: wardName(movement.from_ward_id),
                            bed: bedName(movement.from_bed_id),
                          })}
                        </span>
                      ) : null}
                      {movement.reason ? <span className="mt-1 block">{movement.reason}</span> : null}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-sm text-muted-foreground">{t("nurse.ward.noTransfers")}</p>
              )}
            </div>
          </section>

          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{t("nurse.ward.sectionIncidentTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("nurse.ward.sectionIncidentSubtitle")}</p>
              </div>
              <button
                type="button"
                className="rounded-md border border-border px-3 py-2 text-sm"
                onClick={() => toggleAction("incident")}
              >
                {t("nurse.reportIncident")}
              </button>
            </div>
            {openActions.includes("incident") ? (
              <IncidentReportForm
                patientId={occupant.patient_id}
                admissionId={occupant.admission_id}
                admittedAt={occupant.admitted_at}
                wardId={selectedWard || undefined}
                onSuccess={() => {
                  closeAction("incident");
                  void refreshIncidents();
                }}
              />
            ) : null}
            <IncidentListPanel
              incidents={incidents}
              loading={incidentsLoading}
              error={incidentsError}
            />
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">{t("nurse.ward.sectionPatientOrdersTitle")}</h2>
            <TaskQueue orders={patientOrders} onAccept={acceptOrder} onCheckOff={checkOff} />
          </section>
        </>
      )}
    </main>
  );
}
