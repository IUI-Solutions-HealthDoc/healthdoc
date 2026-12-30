"use client";

import { PatientIdentityCell } from "@/components/common/PatientIdentityCell";
import { PriorityBadge } from "@/components/common/PriorityBadge";
import { RefreshButton } from "@/components/common/RefreshButton";
import { toast } from "@/components/ui/toast";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Overlay } from "@/components/ui/Overlay";
import {
  AlertCircle,
  Clock,
  History,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";

import {
  amendLabResult,
  collectLabSample,
  enterLabResult,
  getLabResultHistory,
  getTestAnalytes,
  listLabWork,
  listSpecimenEvents,
  receiveLabSpecimen,
  recollectLabSpecimen,
  rejectLabSpecimen,
  returnLabResult,
  verifyLabResult,
} from "@/features/lab/api";
import type {
  LabAnalyte,
  LabOrderItem,
  LabResult,
  LabSpecimenEvent,
} from "@/features/lab/types";
import { ApiError, downloadBlob, formatDateTime } from "@/lib/api";
import { printDocument, PrintWindowBlocked } from "@/lib/print-document";
import { workspaceRoles } from "@/lib/auth";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/AsyncState";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";
import { plainResultRows } from "../result-rows";
import { PlainResultForm } from "./PlainResultForm";
import { ResultRowsTable } from "./ResultRowsTable";
import StructuredResultForm from "./StructuredResultForm";

const STATUS_FILTERS: { value: string; labelKey: MessageKey }[] = [
  { value: "all", labelKey: "lab.filter.all" },
  { value: "placed", labelKey: "lab.filter.toCollect" },
  { value: "in_progress", labelKey: "lab.filter.inProgress" },
  { value: "completed", labelKey: "lab.filter.toVerify" },
  { value: "released", labelKey: "lab.filter.released" },
];

const WORKLIST_COLUMNS: MessageKey[] = [
  "lab.col.accession",
  "field.patient",
  "lab.col.test",
  "lab.col.sample",
  "lab.col.status",
  "lab.col.actions",
];

const PAGE_SIZE = 20;

// What each stored status means to the bench. "completed" is a result that
// has been entered and NOT yet verified; showing the bare word next to an
// unverified value read as final (QA 12 Oct 2026).
const LAB_STATUS_LABELS: Record<string, string> = {
  get placed() { return translate("nurse.taskColOrdered"); },
  get in_progress() { return translate("lab.filter.inProgress"); },
  get completed() { return translate("lab.msg.enteredAwaitingVerification"); },
  get released() { return translate("lab.msg.verifiedReleased"); },
  get cancelled() { return translate("appointment.status.cancelled"); },
};

const SPECIMEN_STATUS_LABELS: Record<string, string> = {
  get pending_collection() { return translate("lab.msg.awaitingCollection"); },
  get collected() { return translate("reports.billingMis.col.collected"); },
  get received() { return translate("lab.msg.receivedInLab"); },
  get rejected() { return translate("admin.accountRequests.status.rejected"); },
  get recollected() { return translate("lab.msg.recollectionOrdered"); },
  get not_recorded() { return translate("lab.msg.collectionNotRecorded"); },
};

function StatusChip({ status }: { status: string }) {
  const tone =
    status === "released"
      ? "bg-success-muted text-success"
      : status === "completed"
        ? "bg-warning-muted text-warning"
        : status === "in_progress"
          ? "bg-info-muted text-info"
          : "bg-muted text-muted-foreground";
  return (
    <span className={`inline-block rounded-md px-2 py-1 text-xs font-medium ${tone}`}>
      {LAB_STATUS_LABELS[status] ?? status.replaceAll("_", " ")}
    </span>
  );
}

function SpecimenStatusChip({ status, itemStatus }: { status?: string | null; itemStatus?: string }) {
  // A result exists, so the sample was taken; a specimen still marked
  // pending only means nobody recorded the collection step.
  const resulted = itemStatus === "completed" || itemStatus === "released";
  const s = !status || (status === "pending_collection" && resulted)
    ? resulted ? "not_recorded" : "pending_collection"
    : status;
  const tone =
    s === "received"
      ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
      : s === "collected"
        ? "bg-blue-100 text-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
        : s === "rejected"
          ? "bg-red-100 text-red-800 dark:bg-red-950/50 dark:text-red-300 font-bold"
          : s === "recollected"
            ? "bg-purple-100 text-purple-800 dark:bg-purple-950/50 dark:text-purple-300"
            : "bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300";
  return (
    <span className={`inline-block rounded-md px-2 py-0.5 text-xs font-medium ${tone}`}>
      {SPECIMEN_STATUS_LABELS[s] ?? s.replaceAll("_", " ")}
    </span>
  );
}

type EvaluatedAnalyteRow = {
  value?: unknown;
  unit?: string | null;
  flag?: string;
  analyte_name?: string;
  reference_low?: number | null;
  reference_high?: number | null;
  delta_pct?: number | null;
  delta_warning?: boolean;
};

function ResultTable({ data }: { data: Record<string, unknown> }) {
  const analytes =
    data._analytes && typeof data._analytes === "object" && !Array.isArray(data._analytes)
      ? (data._analytes as Record<string, EvaluatedAnalyteRow>)
      : null;
  const structured = analytes ? Object.entries(analytes) : [];

  if (structured.length > 0) {
    return (
      <div className="mt-3 overflow-x-auto rounded-md border border-border">
        <table className="min-w-full border-collapse text-xs">
          <thead className="bg-muted text-left text-muted-foreground">
            <tr>
              <th className="px-3 py-1.5">Parameter</th>
              <th className="px-3 py-1.5 text-right">Value</th>
              <th className="px-3 py-1.5">Unit</th>
              <th className="px-3 py-1.5">Reference</th>
              <th className="px-3 py-1.5">Flag</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {structured.map(([code, info]) => {
              const flag = info.flag ?? "normal";
              const isCrit = flag.startsWith("critical");
              const isAbn = flag.startsWith("abnormal");
              const ref =
                info.reference_low != null || info.reference_high != null
                  ? `${info.reference_low ?? ""} – ${info.reference_high ?? ""}`.trim()
                  : "—";
              return (
                <tr key={code}>
                  <td className="px-3 py-1.5 font-medium">{info.analyte_name ?? code}</td>
                  <td className="px-3 py-1.5 text-right font-semibold tabular-nums">
                    {String(info.value ?? "—")}
                  </td>
                  <td className="px-3 py-1.5 text-muted-foreground">{info.unit ?? "—"}</td>
                  <td className="px-3 py-1.5 text-muted-foreground tabular-nums">{ref}</td>
                  <td className="px-3 py-1.5">
                    {isCrit ? (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold text-red-700">
                        {flag.replaceAll("_", " ").toUpperCase()}
                      </span>
                    ) : isAbn ? (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                        {flag === "abnormal_low" ? "LOW" : "HIGH"}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Normal</span>
                    )}
                    {info.delta_warning && info.delta_pct != null ? (
                      <span className="ml-1.5 text-[10px] font-semibold text-amber-700">
                        Δ {info.delta_pct > 0 ? `+${info.delta_pct}%` : `${info.delta_pct}%`}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="mt-3">
      <ResultRowsTable rows={plainResultRows(data)} />
    </div>
  );
}

function resultStatusLabel(result: LabResult, t: (key: MessageKey) => string): string {
  // Taken back before release: it was never a report.
  if (result.status === "preliminary" && !result.is_current) return t("lab.resultStatus.returned");
  if (result.status === "preliminary") return t("lab.resultStatus.preliminary");
  if (result.status === "final") return t("lab.resultStatus.final");
  if (result.status === "corrected") return t("lab.resultStatus.corrected");
  return result.status;
}

function ResultHistory({ items }: { items: LabResult[] }) {
  const { t } = useLocale();
  if (items.length === 0) return null;
  return (
    <section className="space-y-3">
      <h3 className="font-medium">{t("lab.ui.resultHistory")}</h3>
      {items.map((result) => (
        <article key={result.id} className="rounded-md border border-border p-4 text-sm">
          <div className="flex flex-wrap justify-between gap-3">
            <strong>{t("lab.ui.versionVersionStatusValue", { version: result.version, status: resultStatusLabel(result, t), value: result.is_current ? t("lab.ui.currentSuffix") : "" })}</strong>
            <span className="text-muted-foreground">{formatDateTime(result.created_at)}</span>
          </div>
          {result.amendment_reason ? (
            <p className="mt-2 text-warning">
              {t(result.status === "preliminary" ? "lab.returnedReason" : "lab.ui.amendmentAmendmentReason", { amendment_reason: result.amendment_reason })}
            </p>
          ) : null}
          <ResultTable data={result.result_data ?? {}} />
          {result.remarks ? <p className="mt-2">{t("lab.ui.remarksRemarks", { remarks: result.remarks })}</p> : null}
          {result.tat_minutes != null ? (
            <p className="mt-1 text-muted-foreground">{t("lab.ui.tatTatMinutesMinutes", { tat_minutes: result.tat_minutes })}</p>
          ) : null}
        </article>
      ))}
    </section>
  );
}

export function LabWorklistPanel() {
  const { t } = useLocale();
  const { user } = useAuth();
  const canManageResults = workspaceRoles(user).includes("lab_tech");
  const [rows, setRows] = useState<LabOrderItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const latestLoad = useRef(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [history, setHistory] = useState<LabResult[]>([]);
  const [barcode, setBarcode] = useState("");
  // null while the test's template is being looked up: no form until then, or
  // what was typed into the plain one would be lost when the template arrives.
  const [analytes, setAnalytes] = useState<LabAnalyte[] | null>(null);
  const [amendReason, setAmendReason] = useState("");
  // null while the reason box for sending a result back is closed.
  const [returnReason, setReturnReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  // An action's refusal and a failed load are different things: one shared
  // state rendered "Unable to load live data · Try again" for a maker-checker
  // refusal (QA 16 Oct 2026).
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [rejectModalOpen, setRejectModalOpen] = useState(false);
  const [rejectionReason, setRejectionReason] = useState("hemolyzed");
  const [rejectionNotes, setRejectionNotes] = useState("");
  const [timelineModalOpen, setTimelineModalOpen] = useState(false);
  const [specimenEvents, setSpecimenEvents] = useState<LabSpecimenEvent[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);

  const selected = useMemo(
    () => rows?.find((row) => row.id === selectedId) ?? null,
    [rows, selectedId],
  );

  const currentResult = useMemo(
    () => history.find((result) => result.is_current) ?? history.at(-1) ?? null,
    [history],
  );

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const load = useCallback(async (manual = false) => {
    // A slow answer to an earlier search must not replace the newer list.
    const thisLoad = ++latestLoad.current;
    setRefreshing(true);
    try {
      const response = await listLabWork({
        page,
        page_size: PAGE_SIZE,
        status: statusFilter,
        search: searched,
      });
      if (thisLoad !== latestLoad.current) return;
      setRows(response.items);
      setTotal(response.total);
      setLoadError(null);
      setLastUpdated(new Date().toISOString());
      const openId = selectedIdRef.current;
      if (openId) {
        const refreshedItem = response.items.find((row) => row.id === openId);
        if (!refreshedItem) {
          setSelectedId(null);
          setHistory([]);
        } else if (manual && refreshedItem.status !== "placed" && refreshedItem.status !== "in_progress") {
          void getLabResultHistory(refreshedItem.id)
            .then((res) => setHistory(res.items))
            .catch(() => undefined);
        }
      }
      if (manual) {
        toast.success(t("lab.worklistRefreshed"));
      }
    } catch (reason) {
      if (thisLoad !== latestLoad.current) return;
      setLoadError(reason instanceof ApiError ? reason.message : t("lab.errLoadWorklist"));
    } finally {
      if (thisLoad === latestLoad.current) setRefreshing(false);
    }
  }, [page, searched, statusFilter, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearched(query.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [statusFilter]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (rejectModalOpen) {
        setRejectModalOpen(false);
      } else if (timelineModalOpen) {
        setTimelineModalOpen(false);
      } else if (selectedId) {
        setSelectedId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rejectModalOpen, timelineModalOpen, selectedId]);

  async function loadHistory(item: LabOrderItem) {
    if (item.status === "placed") {
      setHistory([]);
      return;
    }
    try {
      const response = await getLabResultHistory(item.id);
      setHistory(response.items);
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 404) {
        setHistory([]);
      } else {
        setError(reason instanceof Error ? reason.message : t("lab.errLoadHistory"));
      }
    }
  }

  function selectRow(item: LabOrderItem) {
    setSelectedId(item.id);
    selectedIdRef.current = item.id;
    setBarcode(item.barcode ?? "");
    setAmendReason("");
    setReturnReason(null);
    setMessage(null);
    setError(null);
    setHistory([]);
    setAnalytes(null);
    // By code, or by name for an order from before a typed test got a code.
    getTestAnalytes(item.test_code || item.test_name)
      .then((res) => {
        if (selectedIdRef.current === item.id) setAnalytes(res.items ?? []);
      })
      .catch(() => {
        if (selectedIdRef.current === item.id) setAnalytes([]);
      });
    void loadHistory(item);
  }

  function updateRow(updated: LabOrderItem) {
    setRows(
      (current) =>
        current?.map((row) => {
          if (row.id !== updated.id) return row;
          // Write endpoints omit joined worklist metadata (patient identity and
          // ordering clinician); preserve what was already loaded on the row.
          return {
            ...row,
            ...updated,
            patient_id: updated.patient_id ?? row.patient_id,
            patient_name: updated.patient_name ?? row.patient_name,
            patient_uhid: updated.patient_uhid ?? row.patient_uhid,
            patient_age_years: updated.patient_age_years ?? row.patient_age_years,
            patient_sex: updated.patient_sex ?? row.patient_sex,
            order_number: updated.order_number ?? row.order_number,
            priority: updated.priority ?? row.priority,
            ordered_at: updated.ordered_at ?? row.ordered_at,
            ordered_by_name: updated.ordered_by_name ?? row.ordered_by_name,
          };
        }) ?? [],
    );
  }

  async function collectSample() {
    if (!selected || !barcode.trim()) {
      setError(translate("lab.msg.scanOrEnterABarcodeBefore"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await collectLabSample(selected.id, barcode.trim());
      updateRow(updated);
      setMessage(translate("lab.msg.sampleCollectedResultEntryIsNow"));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("lab.errSampleCollection"));
    } finally {
      setBusy(false);
    }
  }

  async function handleReceiveSpecimen() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await receiveLabSpecimen(selected.id);
      updateRow(updated);
      setMessage(translate("lab.msg.specimenSuccessfullyReceivedAtLaboratoryBench"));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("lab.msg.failedToReceiveSpecimen"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRejectSpecimen() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await rejectLabSpecimen(selected.id, rejectionReason, rejectionNotes);
      updateRow(updated);
      setRejectModalOpen(false);
      setRejectionNotes("");
      setMessage(
        translate("lab.msg.specimenRejectedValueRecollectionCanNow", undefined, { value: rejectionReason.replaceAll("_", " ") }),
      );
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("lab.msg.failedToRejectSpecimen"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRecollectSpecimen() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const created = await recollectLabSpecimen(selected.id);
      // The reply has no patient or order details, and the new sample may
      // belong on another page: without this row the panel just closed.
      const known = Object.fromEntries(Object.entries(created).filter(([, value]) => value != null));
      const newSample = { ...selected, barcode: null, collected_at: null, rejection_reason: null, ...known };
      setRows((current) => [newSample, ...(current ?? [])]);
      selectRow(newSample);
      setMessage(translate("lab.msg.recollectionOrderedNewLinkedAccessionAccession", undefined, { accession_number: created.accession_number }));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("lab.msg.failedToOrderSpecimenRecollection"));
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenTimeline() {
    if (!selected) return;
    setTimelineModalOpen(true);
    setLoadingEvents(true);
    try {
      const events = await listSpecimenEvents(selected.id);
      setSpecimenEvents(events);
    } catch {
      setSpecimenEvents([]);
    } finally {
      setLoadingEvents(false);
    }
  }

  async function enterResult(data: Record<string, unknown>, remarks: string) {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const result = await enterLabResult(selected.id, data, remarks);
      updateRow({ ...selected, status: "completed" });
      setHistory((current) => [...current, result]);
      setMessage(translate("lab.msg.preliminaryResultSavedADifferentLab"));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("lab.errResultEntry"));
    } finally {
      setBusy(false);
    }
  }

  async function verifyResult() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const verified = await verifyLabResult(selected.id);
      updateRow({ ...selected, status: "released" });
      setHistory((current) =>
        current.map((result) => (result.id === verified.id ? verified : result)),
      );
      setMessage(translate("lab.ui.resultVerifiedAndReleased"));
    } catch (reason) {
      if (reason instanceof ApiError && (reason.code === 403 || /different from the person/i.test(reason.message))) {
        setError(translate("lab.msg.anotherLabProfessionalMustVerifyThis"));
      } else {
        setError(reason instanceof ApiError ? reason.message : t("lab.errVerification"));
      }
    } finally {
      setBusy(false);
    }
  }

  async function returnResult() {
    if (!selected || !returnReason?.trim()) {
      setError(t("lab.returnReasonNeeded"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await returnLabResult(selected.id, returnReason);
      updateRow(updated);
      setReturnReason(null);
      setMessage(t("lab.returned"));
      await loadHistory(updated);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("lab.errReturn"));
    } finally {
      setBusy(false);
    }
  }

  async function handlePrintReport(itemId: string) {
    setError(null);
    try {
      await printDocument(async () =>
        (await downloadBlob(`/pathology/order-items/${itemId}/report`)).text(),
      );
    } catch (reason) {
      setError(
        reason instanceof PrintWindowBlocked
          ? t("lab.errPrintBlocked")
          : reason instanceof ApiError
            ? reason.message
            : t("lab.errPrint"),
      );
    }
  }

  async function submitAmendment(data: Record<string, unknown>, remarks: string) {
    if (!selected || !amendReason.trim()) {
      setError(translate("lab.msg.anAmendmentReasonIsRequired"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await amendLabResult(
        selected.id,
        amendReason,
        data,
        remarks.trim() || null,
      );
      setMessage(translate("lab.msg.resultAmendedANewCorrectedVersion"));
      setAmendReason("");
      await loadHistory({ ...selected, status: "released" });
      void load();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("lab.errAmendment"));
    } finally {
      setBusy(false);
    }
  }

  // Shown in the open order: on the page behind the panel nobody saw it.
  const feedback = (
    <>
      {error ? (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">
          {message}
        </p>
      ) : null}
    </>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>
            {rows === null ? t("lab.ui.loadingLiveOrders") : `${total} order${total === 1 ? "" : "s"}`}
          </span>
          {lastUpdated ? (
            <span className="text-xs text-muted-foreground">
              · {formatDateTime(lastUpdated)}
            </span>
          ) : null}
        </div>
        <RefreshButton onClick={() => void load(true)} loading={refreshing} />
      </div>

      <input
        type="search"
        aria-label={t("lab.searchLabel")}
        placeholder={t("lab.searchLabel")}
        value={query}
        maxLength={100}
        onChange={(event) => setQuery(event.target.value)}
        className="h-10 w-full max-w-md rounded-md border border-border bg-card px-3 text-sm outline-none focus:ring-2 focus:ring-primary/20"
      />

      <div className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((filter) => (
          <button
            key={filter.value}
            type="button"
            onClick={() => setStatusFilter(filter.value)}
            className={`rounded-md border px-3 py-1 text-sm ${
              statusFilter === filter.value ? "border-primary text-primary" : "border-border"
            }`}
          >
            {t(filter.labelKey)}
          </button>
        ))}
      </div>

      {rows === null && !loadError ? <LoadingState label={t("lab.loadingOrders")} /> : null}
      {loadError ? <ErrorState message={loadError} onRetry={() => void load()} /> : null}
      {selected ? null : feedback}

      {rows?.length === 0 ? (
        <EmptyState
          title={t(searched ? "lab.emptySearchTitle" : "lab.emptyTitle")}
          description={t(searched ? "lab.emptySearchDescription" : "lab.emptyDescription")}
        />
      ) : null}

      {rows && rows.length > 0 ? (
        <>
          <div className="surface-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="min-w-full border-collapse text-sm">
                <caption className="sr-only">{t("lab.ui.liveLaboratoryWorklist")}</caption>
                <thead className="bg-muted">
                  <tr>
                    {WORKLIST_COLUMNS.map((labelKey) => (
                      <th key={labelKey} scope="col" className="px-4 py-3 text-left">
                        {t(labelKey)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      onClick={() => selectRow(row)}
                      className={`cursor-pointer border-b border-border last:border-none transition-colors ${
                        selectedId === row.id ? "bg-primary/10" : "hover:bg-muted/40"
                      }`}
                    >
                      <td className="px-4 py-3">
                        <span className="font-mono">{row.accession_number}</span>
                        <span className="mt-0.5 block text-xs text-muted-foreground">{formatDateTime(row.created_at)}</span>
                      </td>
                      <td className="px-4 py-3"><PatientIdentityCell row={row} /></td>
                      <td className="px-4 py-3 font-medium">
                        {row.test_name} <PriorityBadge priority={row.priority} />
                        <OutsourcedBadge processing={row.processing} partner={row.partner_lab} />
                      </td>
                      <td className="px-4 py-3">
                        <SpecimenStatusChip status={row.specimen_status} itemStatus={row.status} />
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {[row.sample_type, row.barcode].filter(Boolean).join(" · ")}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <StatusChip status={row.status} />
                      </td>
                      <td className="sticky right-0 bg-card px-4 py-3 text-right">
                        <button
                          type="button"
                          className="font-medium text-primary underline"
                          onClick={(e) => {
                            e.stopPropagation();
                            selectRow(row);
                          }}
                        >
                          {t("common.open")}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {totalPages > 1 ? (
            <div className="flex items-center justify-between text-sm">
              <button
                type="button"
                disabled={page <= 1}
                className="rounded-md border border-border px-3 py-1 disabled:opacity-40"
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                {t("common.previous")}
              </button>
              <span className="text-muted-foreground">{t("lab.ui.pagePageOfTotalpages", { page, totalPages })}</span>
              <button
                type="button"
                disabled={page >= totalPages}
                className="rounded-md border border-border px-3 py-1 disabled:opacity-40"
                onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              >
                {t("common.next")}
              </button>
            </div>
          ) : null}
        </>
      ) : null}

      {selected ? (
        <div
          className="fixed inset-x-0 top-16 bottom-0 z-40 flex justify-end bg-black/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label={selected.test_name}
          onClick={() => setSelectedId(null)}
        >
          <section
            className="h-full w-full max-w-2xl overflow-y-auto bg-card px-6 pb-6 pt-0 shadow-2xl space-y-5 border-l border-border"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 z-10 -mx-6 flex items-start justify-between gap-3 border-b border-border bg-card px-6 py-4">
              <div className="min-w-0 flex-1">
                <h2 className="text-lg font-semibold text-foreground">{selected.test_name}</h2>
                <p className="text-sm text-muted-foreground">
                  {selected.accession_number} · {selected.sample_type}
                </p>
                <p className="text-sm"><PatientIdentityCell row={selected} /></p>
                {selected.patient_age_years == null || selected.patient_age_years < 18 ? (
                  <p role="note" className="mt-1 text-xs font-medium text-amber-800">
                    {t("lab.ui.referenceRangesAndFlagsHereAre")}{selected.patient_age_years == null ? " the patient's age" : " paediatric ranges"}.
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {history.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => void handlePrintReport(selected.id)}
                    className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    {t("lab.ui.printReport")}
                  </button>
                ) : null}
                <StatusChip status={selected.status} />
                <button
                  type="button"
                  onClick={() => setSelectedId(null)}
                  aria-label={t("common.close")}
                  className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

          {!canManageResults && (
            <p className="text-sm text-muted-foreground">{t("lab.ui.readOnlyResultViewSampleCollection")}</p>
          )}

          {feedback}

          {/* Order metadata — visible before and after specimen collection */}
          <div className="rounded-lg border border-border bg-muted/15 p-4">
            <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("lab.ui.orderDetails")}
            </h3>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
              {selected.order_number ? (
                <div>
                  <dt className="text-muted-foreground">{t("lab.ui.orderNumber")}</dt>
                  <dd className="font-mono font-medium text-foreground">{selected.order_number}</dd>
                </div>
              ) : null}
              {selected.priority ? (
                <div>
                  <dt className="text-muted-foreground">{t("lab.ui.priority")}</dt>
                  <dd className="font-medium uppercase text-foreground">{selected.priority}</dd>
                </div>
              ) : null}
              {selected.ordered_by_name ? (
                <div>
                  <dt className="text-muted-foreground">{t("lab.ui.orderedBy")}</dt>
                  <dd className="font-medium text-foreground">{selected.ordered_by_name}</dd>
                </div>
              ) : null}
              <div>
                <dt className="text-muted-foreground">{t("lab.ui.orderedAt")}</dt>
                <dd className="font-medium text-foreground">
                  {formatDateTime(selected.ordered_at ?? selected.created_at)}
                </dd>
              </div>
              {selected.barcode ? (
                <div>
                  <dt className="text-muted-foreground">{t("lab.ui.sampleBarcode")}</dt>
                  <dd className="font-mono font-medium text-foreground">{selected.barcode}</dd>
                </div>
              ) : null}
              {selected.collected_at ? (
                <div>
                  <dt className="text-muted-foreground">{t("lab.ui.collectedAt")}</dt>
                  <dd className="font-medium text-foreground">{formatDateTime(selected.collected_at)}</dd>
                </div>
              ) : null}
            </dl>
          </div>

          {/* Specimen Quality Control & Lifecycle */}
          <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("lab.ui.specimenStatus")}</span>
                <SpecimenStatusChip status={selected.specimen_status} itemStatus={selected.status} />
                {selected.recollected_from_id && (
                  <span className="rounded-full bg-purple-500/10 px-2 py-0.5 text-[10px] font-medium text-purple-600 dark:text-purple-300">{t("lab.ui.linkedRecollection")}</span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleOpenTimeline()}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <History size={13} />{" "}{t("lab.ui.specimenTimeline")}</button>
            </div>

            {selected.specimen_status === "rejected" && (
              <div className="rounded-md border border-red-300 bg-red-50 p-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
                <div className="font-semibold flex items-center gap-1.5 text-red-700 dark:text-red-300">
                  <XCircle size={15} />{" "}{t("lab.ui.specimenRejected")}{" "}{selected.rejection_reason?.replaceAll("_", " ")}
                </div>
                <p className="mt-1 text-muted-foreground">{t("lab.ui.theCollectedSampleDidNotMeet")}</p>
                {canManageResults && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRecollectSpecimen()}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-red-700 disabled:opacity-50"
                  >
                    <RotateCcw size={13} />{" "}{t("lab.ui.orderRecollectionSpawnLinkedSpecimen")}</button>
                )}
              </div>
            )}

            {canManageResults && selected.specimen_status === "collected" && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleReceiveSpecimen()}
                  className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50"
                >
                  {t("lab.receiveAtBench")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setRejectModalOpen(true)}
                  className="rounded-md border border-red-300 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 shadow-xs hover:bg-red-100 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300 disabled:opacity-50"
                >
                  {t("lab.rejectSpecimen")}
                </button>
              </div>
            )}

            {canManageResults && selected.specimen_status === "received" && selected.status === "in_progress" && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">{t("lab.ui.sampleVerifiedReadyForBenchTesting")}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setRejectModalOpen(true)}
                  className="rounded-md border border-red-200 px-2.5 py-1 text-xs text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950/30"
                >{t("lab.ui.rejectOnBenchDefect")}</button>
              </div>
            )}
          </div>

          {canManageResults && selected.status === "placed" ? (
            <div className="space-y-3">
              <label className="block max-w-md space-y-1 text-sm">
                <span className="text-muted-foreground">{t("lab.ui.sampleBarcode")}</span>
                <input
                  className="w-full rounded-md border border-border px-3 py-2"
                  value={barcode}
                  onChange={(event) => setBarcode(event.target.value)}
                  placeholder={t("lab.ui.scanOrEnterBarcode")}
                />
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={() => void collectSample()}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              >
                {busy ? t("lab.statusSaving") : t("lab.confirmSampleCollection")}
              </button>
            </div>
          ) : null}

          {canManageResults && selected.status === "in_progress" && selected.specimen_status !== "rejected" ? (
            analytes === null ? (
              <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
            ) : analytes.length > 0 ? (
              <StructuredResultForm
                key={selected.id}
                analytes={analytes}
                testName={selected.test_name}
                busy={busy}
                onSubmit={enterResult}
              />
            ) : (
              <PlainResultForm
                key={selected.id}
                testName={selected.test_name}
                submitLabel={t("lab.savePreliminaryResult")}
                busy={busy}
                onSubmit={enterResult}
              />
            )
          ) : null}

          {canManageResults && selected.status === "completed" ? (
            <div className="space-y-3 rounded-md border border-warning bg-warning-muted p-4 text-sm">
              <p>{t("lab.ui.thisPreliminaryResultNeedsIndependentVerification")}</p>
              {returnReason === null ? (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void verifyResult()}
                    className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {busy ? t("lab.statusVerifying") : t("lab.verifyAndRelease")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setReturnReason("")}
                    className="rounded-md border border-border bg-card px-4 py-2 font-medium text-foreground disabled:opacity-50"
                  >
                    {t("lab.sendBack")}
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="block space-y-1">
                    <span>{t("lab.returnReasonLabel")}</span>
                    <input
                      className="w-full rounded-md border border-border bg-card px-3 py-2 text-foreground"
                      value={returnReason}
                      maxLength={500}
                      onChange={(event) => setReturnReason(event.target.value)}
                    />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy || !returnReason.trim()}
                      onClick={() => void returnResult()}
                      className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
                    >
                      {t("lab.sendBack")}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setReturnReason(null)}
                      className="rounded-md border border-border bg-card px-4 py-2 text-foreground"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {selected.status === "released" ? (
            <div className="space-y-4">
              <p className="rounded-md bg-success-muted p-3 text-sm text-success">{t("lab.ui.resultVerifiedAndReleased")}</p>
              {canManageResults && (currentResult?.status === "final" || currentResult?.status === "corrected") ? (
                <div className="space-y-3 rounded-md border border-border p-4">
                  <h3 className="font-medium">{t("lab.ui.amendReleasedResult")}</h3>
                  <p className="text-xs text-muted-foreground">{t("lab.ui.createsANewCorrectedVersionThe")}</p>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t("lab.ui.amendmentReason")}</span>
                    <input
                      className="w-full rounded-md border border-border px-3 py-2"
                      value={amendReason}
                      onChange={(event) => setAmendReason(event.target.value)}
                      placeholder={t("lab.ui.whyIsThisResultBeingCorrected")}
                    />
                  </label>
                  {analytes === null ? (
                    <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
                  ) : analytes.length > 0 ? (
                    <StructuredResultForm
                      key={currentResult.id}
                      analytes={analytes}
                      testName={selected.test_name}
                      initialValues={currentResult.result_data}
                      initialRemarks={currentResult.remarks ?? ""}
                      submitLabel={t("lab.submitAmendment")}
                      busy={busy}
                      disabled={!amendReason.trim()}
                      onSubmit={submitAmendment}
                    />
                  ) : (
                    <PlainResultForm
                      key={currentResult.id}
                      testName={selected.test_name}
                      initialData={currentResult.result_data}
                      initialRemarks={currentResult.remarks ?? ""}
                      submitLabel={t("lab.submitAmendment")}
                      busy={busy}
                      disabled={!amendReason.trim()}
                      onSubmit={submitAmendment}
                    />
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <ResultHistory items={history} />
          </section>
        </div>
      ) : null}

      {/* Specimen Rejection Modal */}
      {rejectModalOpen && (
        <Overlay onClose={() => setRejectModalOpen(false)} labelledBy="window-title-labworklistpanel-1" className="z-[60]">
          <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl">
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 id="window-title-labworklistpanel-1" className="font-semibold text-base text-foreground flex items-center gap-2 text-red-600 dark:text-red-400">
                <AlertCircle size={18} /> {t("lab.rejectSpecimenTitle")}
              </h3>
              <button
                type="button"
                onClick={() => setRejectModalOpen(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X size={18} />
              </button>
            </div>

            <div className="mt-4 space-y-4">
              <label className="block space-y-1 text-xs">
                <span className="font-semibold text-foreground">{t("lab.ui.rejectionReason")}</span>
                <select
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                >
                  <option value="hemolyzed">{t("lab.ui.hemolyzedSample")}</option>
                  <option value="clotted">{t("lab.ui.clottedSample")}</option>
                  <option value="insufficient_quantity">{t("lab.ui.insufficientSpecimenVolumeQns")}</option>
                  <option value="wrong_container">{t("lab.ui.wrongSpecimenContainerAdditive")}</option>
                  <option value="unlabeled">{t("lab.ui.unlabeledOrMislabeledSpecimen")}</option>
                  <option value="broken_tube">{t("lab.ui.brokenContainerOrLeakInTransit")}</option>
                  <option value="other">{t("lab.ui.otherReason")}</option>
                </select>
              </label>

              <label className="block space-y-1 text-xs">
                <span className="font-semibold text-foreground">{t("lab.ui.notesObservations")}</span>
                <textarea
                  value={rejectionNotes}
                  onChange={(e) => setRejectionNotes(e.target.value)}
                  placeholder={t("lab.ui.describeSpecimenDefectOrReasonFor")}
                  rows={3}
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2 border-t border-border pt-4">
              <button
                type="button"
                onClick={() => setRejectModalOpen(false)}
                className="rounded-lg border border-border px-4 py-2 text-xs font-medium text-foreground hover:bg-muted"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRejectSpecimen()}
                className="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-red-700 disabled:opacity-50"
              >
                {busy ? t("lab.statusRejecting") : t("lab.confirmRejection")}
              </button>
            </div>
          </div>
        </Overlay>
      )}

      {/* Specimen Timeline Modal */}
      {timelineModalOpen && (
        <Overlay onClose={() => setTimelineModalOpen(false)} labelledBy="window-title-labworklistpanel-2" className="z-[60]">
          <div className="w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-xl">
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 id="window-title-labworklistpanel-2" className="font-semibold text-base text-foreground flex items-center gap-2">
                <History size={18} />{" "}{t("lab.ui.specimenAuditTimeline")}</h3>
              <button
                type="button"
                onClick={() => setTimelineModalOpen(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X size={18} />
              </button>
            </div>

            <div className="mt-4 max-h-80 overflow-y-auto space-y-3">
              {loadingEvents ? (
                <div className="py-8 text-center text-xs text-muted-foreground animate-pulse">{t("lab.ui.loadingSpecimenEvents")}</div>
              ) : specimenEvents.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">{t("lab.ui.noLifecycleEventsRecordedForThis")}</div>
              ) : (
                <div className="relative pl-6 space-y-4 border-l-2 border-primary/30 ml-2">
                  {specimenEvents.map((evt) => (
                    <div key={evt.id} className="relative text-xs">
                      <div className="absolute -left-[31px] top-0.5 h-3 w-3 rounded-full bg-primary ring-4 ring-background" />
                      <div className="font-semibold uppercase tracking-wider text-foreground">
                        {evt.event_type.replaceAll("_", " ")}
                      </div>
                      <div className="text-[11px] text-muted-foreground flex items-center gap-2 mt-0.5">
                        <Clock size={11} /> {formatDateTime(evt.created_at)}
                      </div>
                      {evt.rejection_reason && (
                        <div className="mt-1 text-red-600 dark:text-red-400 font-medium">{t("lab.ui.reasonValue", { value: evt.rejection_reason.replaceAll("_", " ") })}</div>
                      )}
                      {evt.notes && (
                        <div className="mt-1 text-muted-foreground italic">&ldquo;{evt.notes}&rdquo;</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="mt-6 flex justify-end border-t border-border pt-3">
              <button
                type="button"
                onClick={() => setTimelineModalOpen(false)}
                className="rounded-lg border border-border px-4 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
              >{t("common.close")}</button>
            </div>
          </div>
        </Overlay>
      )}
    </div>
  );
}
