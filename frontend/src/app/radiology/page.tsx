"use client";

import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";
import { PatientIdentityCell } from "@/components/common/PatientIdentityCell";
import { useCallback, useEffect, useState } from "react";

import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { toast } from "@/components/ui/toast";
import {
  amendRadiologyReport,
  cancelScan,
  draftRadiologyReport,
  getRadiologyFhirBundle,
  getRadiologyReports,
  listOrderItemAttachments,
  listRadiologyWork,
  markScanComplete,
  rescheduleScan,
  scheduleScan,
  signOffRadiologyReport,
  updateScanPacsMetadata,
  uploadOrderAttachment,
} from "@/features/radiology/api";
import type {
  RadiologyAttachment,
  RadiologyOrderItem,
  RadiologyReport,
} from "@/features/radiology/types";
import { ApiError, api, downloadBlob, formatDateTime } from "@/lib/api";
import { workspaceRoles } from "@/lib/auth";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import { Download, FileUp, Image as ImageIcon } from "lucide-react";

const REPORT_TEMPLATES: { id: string; label: string; findings: string; impression: string }[] = [
  {
    id: "cxr_normal",
    label: "CXR Normal",
    findings: "Both lung fields are clear with no focal consolidation, pleural effusion, or pneumothorax. Cardiothoracic ratio is within normal limits. Costophrenic angles are sharp. Bony thorax and soft tissues are unremarkable.",
    impression: "Normal chest radiograph.",
  },
  {
    id: "usg_abd_normal",
    label: "USG Abdomen Normal",
    findings: "Liver is normal in size and echotexture with no focal lesion. Gallbladder is well distended with normal wall thickness and no calculus. Pancreas, spleen, and both kidneys are normal in size and echotexture with no hydronephrosis or calculus. Urinary bladder is well distended. No free fluid in peritoneal cavity.",
    impression: "No significant abnormality detected on abdominal ultrasonography.",
  },
  {
    id: "ct_head_normal",
    label: "CT Head Normal",
    findings: "Cerebral and cerebellar parenchyma show normal attenuation with preserved grey-white differentiation. No acute intracranial haemorrhage, infarct, mass effect, or midline shift. Ventricles and basal cisterns are normal. Calvarium and visualized paranasal sinuses are unremarkable.",
    impression: "Normal non-contrast CT head.",
  },
];

const WORKFLOW: { status: string; labelKey: MessageKey; hint: string }[] = [
  { status: "placed", labelKey: "radiology.filter.toSchedule", get hint() { return translate("radiology.msg.orderedNotYetBookedOntoA"); } },
  { status: "scheduled", labelKey: "radiology.filter.booked", get hint() { return translate("radiology.msg.slotAssignedPatientNotYetImaged"); } },
  { status: "scanned", labelKey: "radiology.filter.toReport", get hint() { return translate("radiology.msg.imagedAwaitingARadiologist"); } },
  { status: "reporting", labelKey: "radiology.filter.preliminary", get hint() { return translate("radiology.msg.draftedNotSignedOff"); } },
  { status: "released", labelKey: "radiology.filter.released", get hint() { return translate("radiology.msg.signedAndAvailableToTheOrdering"); } },
  { status: "cancelled", labelKey: "radiology.filter.cancelled", get hint() { return translate("radiology.msg.cancelledBeforeImaging"); } },
];

const RADIOLOGY_COLUMNS: MessageKey[] = [
  "radiology.col.accession",
  "field.patient",
  "radiology.col.scan",
  "radiology.col.slot",
  "radiology.col.status",
];

interface ImagingMachine {
  id: string;
  name: string;
  category: string;
  status: string;
  asset_tag: string | null;
}

/**
 * The machine, picked from the equipment register when the facility keeps
 * one, so "xr-01" and "XR-01" cannot become two machines (QA 12 Oct 2026).
 * A machine that is down or in maintenance is shown but cannot be chosen.
 * Without registered imaging equipment the field stays free text.
 */
function MachinePicker({ machines, value, onChange, placeholder }: {
  machines: ImagingMachine[] | null;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const { t } = useLocale();
  if (machines && machines.length > 0) {
    return (
      <select className="w-full rounded-md border border-border px-3 py-2" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("radiology.ui.chooseMachine")}</option>
        {machines.map((m) => (
          <option key={m.id} value={m.name} disabled={m.status !== "working"}>
            {m.name}{m.asset_tag ? ` (${m.asset_tag})` : ""}{m.status !== "working" ? ` — ${m.status}` : ""}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input maxLength={50} className="w-full rounded-md border border-border px-3 py-2" value={value}
      onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
  );
}

function StatusChip({ status }: { status: string }) {
  const { t } = useLocale();
  const tone =
    status === "released"
      ? "bg-success-muted text-success"
      : status === "reporting"
        ? "bg-warning-muted text-warning"
        : status === "cancelled"
          ? "bg-danger-muted text-danger"
          : "bg-muted text-muted-foreground";
  // The same words as the stage tabs above: the chip said "reporting" while
  // the tab said "Preliminary" for the same scan (QA 12 Oct 2026).
  const stage = WORKFLOW.find((s) => s.status === status);
  return (
    <span className={`whitespace-nowrap rounded-full px-2 py-1 text-xs font-medium ${tone}`}>
      {stage ? t(stage.labelKey) : status.replaceAll("_", " ")}
    </span>
  );
}

const PAGE_SIZE = 20;

function RadiologyPageContent() {
  const { t } = useLocale();
  const { user } = useAuth();
  const heldRoles = workspaceRoles(user);
  // Multi-role safe: a doctor who is also HOD keeps reporting rights.
  const canOperate = heldRoles.includes("radiology_tech");
  const canReport = heldRoles.includes("doctor");
  const [items, setItems] = useState<RadiologyOrderItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<RadiologyOrderItem | null>(null);
  const [reports, setReports] = useState<RadiologyReport[]>([]);
  const [busy, setBusy] = useState(false);

  const [slot, setSlot] = useState("");
  const [machine, setMachine] = useState("");
  const [machines, setMachines] = useState<ImagingMachine[] | null>(null);
  useEffect(() => {
    api<ImagingMachine[]>("/equipment")
      .then((rows) => setMachines(rows.filter((m) => m.category === "imaging" && m.status !== "retired")))
      .catch(() => setMachines([]));
  }, []);
  const [findings, setFindings] = useState("");
  const [impression, setImpression] = useState("");
  const [pacsStudyUid, setPacsStudyUid] = useState("");
  const [contrastUsed, setContrastUsed] = useState(false);
  const [radiationDose, setRadiationDose] = useState("");
  const [isCriticalFinding, setIsCriticalFinding] = useState(false);
  const [amending, setAmending] = useState(false);
  const [amendFindings, setAmendFindings] = useState("");
  const [amendImpression, setAmendImpression] = useState("");
  const [amendCritical, setAmendCritical] = useState(false);
  const [amendReason, setAmendReason] = useState("");
  const [rescheduleReason, setRescheduleReason] = useState("");
  const [cancelReason, setCancelReason] = useState("");
  const [rescheduleSlot, setRescheduleSlot] = useState("");
  const [rescheduleMachine, setRescheduleMachine] = useState("");

  const [fhirBundle, setFhirBundle] = useState<Record<string, unknown> | null>(null);
  const [fhirError, setFhirError] = useState<string | null>(null);
  const [fhirLoading, setFhirLoading] = useState(false);

  const [attachments, setAttachments] = useState<RadiologyAttachment[]>([]);
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const response = await listRadiologyWork({ status: filter, page, pageSize: PAGE_SIZE });
      setItems(response.items);
      setTotal(response.total);
      if (response.stage_counts) {
        setCounts(response.stage_counts);
      }
      setError(null);
      return response.items;
    } catch (e) {
      setError(
        e instanceof ApiError && e.isModuleDisabled
          ? t("radiology.moduleDisabled")
          : e instanceof Error
            ? e.message
            : t("radiology.errLoadWorklist"),
      );
      setItems([]);
      return [];
    } finally {
      setLoading(false);
    }
  }, [filter, page, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setPage(1);
  }, [filter]);

  const loadReports = useCallback(async (itemId: string) => {
    try {
      const history = await getRadiologyReports(itemId);
      setReports(history.items);
      const current = history.items.find((r) => r.is_current);
      if (current) {
        setFindings(current.findings);
        setImpression(current.impression);
        setIsCriticalFinding(Boolean(current.is_critical));
      }
      return history.items;
    } catch {
      setReports([]);
      return [];
    }
  }, []);

  const loadAttachments = useCallback(async (itemId: string) => {
    setAttachmentsLoading(true);
    setAttachmentError(null);
    try {
      const res = await listOrderItemAttachments(itemId);
      setAttachments(res.items);
    } catch {
      setAttachments([]);
    } finally {
      setAttachmentsLoading(false);
    }
  }, []);

  const openItem = useCallback(
    async (item: RadiologyOrderItem) => {
      setSelected(item);
      setSlot("");
      setMachine(item.machine_id ?? "");
      setFindings("");
      setImpression("");
      setPacsStudyUid(item.pacs_study_uid ?? "");
      setContrastUsed(Boolean(item.contrast_used));
      setRadiationDose(item.radiation_dose ?? "");
      setIsCriticalFinding(Boolean(item.is_critical_finding));
      setAmending(false);
      setAmendFindings("");
      setAmendImpression("");
      setAmendCritical(Boolean(item.is_critical_finding));
      setAmendReason("");
      setRescheduleReason("");
      setCancelReason("");
      setRescheduleSlot("");
      setRescheduleMachine(item.machine_id ?? "");
      setFhirBundle(null);
      setFhirError(null);
      await loadReports(item.id);
      void loadAttachments(item.id);
    },
    [loadReports, loadAttachments],
  );

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !selected) return;
    setUploadingFile(true);
    setAttachmentError(null);
    try {
      await uploadOrderAttachment(selected.order_id, file, selected.id);
      await loadAttachments(selected.id);
    } catch (err) {
      setAttachmentError(err instanceof Error ? err.message : t("radiology.errUploadAttachment"));
    } finally {
      setUploadingFile(false);
      e.target.value = "";
    }
  }

  async function handleDownloadAttachment(att: RadiologyAttachment) {
    try {
      const blob = await downloadBlob(`/radiology/attachments/${att.id}/download`);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = att.file_name;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch {
      setAttachmentError(t("radiology.errDownloadAttachment"));
    }
  }

  const syncSelected = useCallback(
    async (itemId: string, freshItems?: RadiologyOrderItem[]) => {
      const list =
        freshItems ??
        (await listRadiologyWork({ status: filter, page, pageSize: PAGE_SIZE })).items;
      setItems(list);
      const updated = list.find((item) => item.id === itemId) ?? null;
      if (updated) {
        setSelected(updated);
        setPacsStudyUid(updated.pacs_study_uid ?? "");
        setContrastUsed(Boolean(updated.contrast_used));
        setRadiationDose(updated.radiation_dose ?? "");
        // Scheduling refreshes the row without reopening it. Carry the saved
        // machine into the newly displayed reschedule form too.
        setRescheduleMachine(updated.machine_id ?? "");
      }
      await loadReports(itemId);
    },
    [filter, page, loadReports],
  );

  const run = useCallback(
    async (action: () => Promise<unknown>, failure: string) => {
      if (!selected) return;
      const itemId = selected.id;
      setBusy(true);
      setError(null);
      try {
        await action();
        const freshItems = await refresh();
        await syncSelected(itemId, freshItems);
      } catch (e) {
        setError(e instanceof Error ? e.message : failure);
      } finally {
        setBusy(false);
      }
    },
    [refresh, selected, syncSelected],
  );

  const loadFhir = useCallback(async () => {
    if (!selected) return;
    setFhirLoading(true);
    setFhirError(null);
    try {
      setFhirBundle(await getRadiologyFhirBundle(selected.id));
    } catch (e) {
      setFhirBundle(null);
      setFhirError(e instanceof ApiError ? e.message : t("radiology.errLoadFhir"));
    } finally {
      setFhirLoading(false);
    }
  }, [selected, t]);

  useEffect(() => {
    if (selected && (selected.status === "released" || selected.status === "reporting")) {
      void loadFhir();
    } else {
      setFhirBundle(null);
      setFhirError(null);
    }
  }, [loadFhir, selected]);

  // Counted per stage, not from the rows on screen: those are already
  // filtered, so every other tab's count vanished (QA 12 Oct 2026).
  // A scan from another stage must not stay open under "Nothing in this stage".
  useEffect(() => {
    if (selected && !items.some((item) => item.id === selected.id)) setSelected(null);
  }, [items, selected]);

  const currentReport = reports.find((r) => r.is_current) ?? null;
  const showingFrom = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const showingTo = Math.min(total, page * PAGE_SIZE);

  return (
    <PageShell>
      <PageHeader
        title={t("radiology.title")}
        subtitle={t(canOperate || canReport ? "radiology.subtitle" : "radiology.subtitleReadOnly")}
        actions={<RefreshButton onClick={() => void refresh()} loading={loading} />}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={`h-9 rounded-md border px-3 text-sm ${
              filter === "all" ? "border-primary bg-primary/5 font-medium text-primary" : "border-border bg-card hover:bg-muted"
            }`}
          >
            {t("radiology.filter.all")}
          </button>
          {WORKFLOW.map((stage) => (
            <button
              key={stage.status}
              type="button"
              title={stage.hint}
              onClick={() => setFilter(stage.status)}
              className={`h-9 rounded-md border px-3 text-sm ${
                filter === stage.status ? "border-primary bg-primary/5 font-medium text-primary" : "border-border bg-card hover:bg-muted"
              }`}
            >
              {t(stage.labelKey)}
              {counts[stage.status] ? ` (${counts[stage.status]})` : ""}
            </button>
          ))}
        </div>
        {total > 0 && (
          <p className="text-xs text-muted-foreground">
            {t("radiology.ui.showingRange", { from: showingFrom, to: showingTo, total })}
          </p>
        )}
      </div>

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section className="surface-card min-w-0 overflow-hidden">
          {loading ? (
            <p className="p-6 text-sm text-muted-foreground">{t("radiology.loadingWorklist")}</p>
          ) : items.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">{t("radiology.emptyStage")}</p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="min-w-full border-collapse">
                  <thead className="bg-muted">
                    <tr>
                      {RADIOLOGY_COLUMNS.map((labelKey) => (
                        <th key={labelKey} className="px-4 py-3 text-left text-xs">
                          {t(labelKey)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr
                        key={item.id}
                        onClick={() => void openItem(item)}
                        className={`cursor-pointer border-b border-border ${
                          selected?.id === item.id ? "bg-muted" : ""
                        }`}
                      >
                        <td className="px-4 py-3 font-mono text-xs">{item.accession_number}</td>
                        <td className="px-4 py-3 text-sm"><PatientIdentityCell row={item} /></td>
                        <td className="px-4 py-3">
                          <div className="text-sm font-medium">
                            {item.scan_type}
                            <OutsourcedBadge processing={item.processing} partner={item.partner_lab} />
                          </div>
                          <div className="text-xs uppercase text-muted-foreground">
                            {item.modality}
                            {item.machine_id ? ` · ${item.machine_id}` : ""}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {item.scheduled_at ? formatDateTime(item.scheduled_at) : "—"}
                        </td>
                        <td className="px-4 py-3">
                          <StatusChip status={item.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {totalPages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-muted-foreground">
                  <span>
                    {t("radiology.ui.showingRange", { from: showingFrom, to: showingTo, total })} · {t("common.pageOf", { page, pages: totalPages })}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={page <= 1 || loading}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="h-8 rounded-md border border-border bg-card px-3 font-medium text-foreground hover:bg-muted disabled:opacity-50"
                    >
                      {t("common.previous")}
                    </button>
                    <button
                      type="button"
                      disabled={page >= totalPages || loading}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      className="h-8 rounded-md border border-border bg-card px-3 font-medium text-foreground hover:bg-muted disabled:opacity-50"
                    >
                      {t("common.next")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>

        <section className="surface-card min-w-0 space-y-5 overflow-hidden p-5">
          {!selected ? (
            <p className="text-sm text-muted-foreground">
              {t("radiology.selectScanHint")}
            </p>
          ) : (
            <>
              <div>
                <h2 className="text-lg font-semibold">{selected.scan_type}</h2>
                <p className="text-xs text-muted-foreground">
                  {selected.accession_number} · <StatusChip status={selected.status} />
                </p>
                <p className="mt-1 text-sm"><PatientIdentityCell row={selected} /></p>
              </div>

              {!canOperate && (selected.status === "placed" || selected.status === "scheduled") && (
                <p className="text-sm text-muted-foreground">
                  {t("radiology.techSchedulingHint")}
                </p>
              )}

              {canOperate && selected.status === "placed" && (
                <div className="space-y-3">
                  <p className="text-sm font-medium">{t("radiology.bookSlot")}</p>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t("radiology.scheduledAt")}</span>
                    <input
                      type="datetime-local"
                      className="w-full rounded-md border border-border px-3 py-2"
                      value={slot}
                      onChange={(e) => setSlot(e.target.value)}
                    />
                  </label>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t("radiology.machine")}</span>
                    <MachinePicker machines={machines} value={machine} onChange={setMachine}
                      placeholder={t("radiology.machinePlaceholder")} />
                  </label>
                  <button
                    type="button"
                    disabled={busy || !slot || !machine.trim()}
                    className="rounded-md bg-primary px-4 py-2 text-sm text-white disabled:opacity-50"
                    onClick={() =>
                      void run(
                        () =>
                          scheduleScan(
                            selected.id,
                            new Date(slot).toISOString(),
                            machine.trim(),
                          ),
                        t("radiology.errSchedule"),
                      )
                    }
                  >
                    {t("radiology.schedule")}
                  </button>
                </div>
              )}

              {canOperate && selected.status === "scheduled" && (
                <div className="space-y-3">
                  <p className="text-sm">
                    {t("radiology.bookedFor", {
                      when: selected.scheduled_at ? formatDateTime(selected.scheduled_at) : "—",
                      machine: selected.machine_id
                        ? t("radiology.bookedOnMachine", { machine: selected.machine_id })
                        : "",
                    })}
                  </p>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t("radiology.ui.pacsStudyUid")}</span>
                    <input
                      className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs"
                      value={pacsStudyUid}
                      onChange={(e) => setPacsStudyUid(e.target.value)}
                      placeholder={t("radiology.ui.optionalDicomStudyInstanceUid")}
                    />
                  </label>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t("radiology.ui.radiationDose")}</span>
                    <input
                      className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                      value={radiationDose}
                      onChange={(e) => setRadiationDose(e.target.value)}
                      placeholder={t("radiology.ui.radiationDosePlaceholder")}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-xs font-medium text-foreground">
                    <input
                      type="checkbox"
                      checked={contrastUsed}
                      onChange={(e) => setContrastUsed(e.target.checked)}
                    />
                    {t("radiology.ui.contrastUsed")}
                  </label>
                  <button
                    type="button"
                    disabled={busy}
                    className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-white disabled:opacity-50"
                    onClick={() =>
                      void run(
                        () =>
                          markScanComplete(selected.id, {
                            pacs_study_uid: pacsStudyUid,
                            contrast_used: contrastUsed,
                            radiation_dose: radiationDose,
                          }),
                        t("radiology.errComplete"),
                      )
                    }
                  >
                    {t("radiology.markScanComplete")}
                  </button>
                  <div className="space-y-3 border-t border-border pt-3">
                    <p className="text-sm font-medium">{t("receptionist.reschedule")}</p>
                    <label className="block space-y-1 text-sm">
                      <span className="text-muted-foreground">{t("radiology.ui.newSlot")}</span>
                      <input
                        type="datetime-local"
                        className="w-full rounded-md border border-border px-3 py-2"
                        value={rescheduleSlot}
                        onChange={(event) => setRescheduleSlot(event.target.value)}
                      />
                    </label>
                    <label className="block space-y-1 text-sm">
                      <span className="text-muted-foreground">{t("radiology.machine")}</span>
                      <MachinePicker machines={machines} value={rescheduleMachine} onChange={setRescheduleMachine} />
                    </label>
                    <label className="block space-y-1 text-sm">
                      <span className="text-muted-foreground">{t("inventory.adjustment.reason")}</span>
                      <input
                        minLength={5}
                        maxLength={500}
                        className="w-full rounded-md border border-border px-3 py-2"
                        value={rescheduleReason}
                        onChange={(event) => setRescheduleReason(event.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={
                        busy ||
                        !rescheduleSlot ||
                        !rescheduleMachine.trim() ||
                        rescheduleReason.trim().length < 5
                      }
                      className="rounded-md border border-primary px-4 py-2 text-sm text-primary disabled:opacity-50"
                      onClick={() =>
                        void run(
                          () =>
                            rescheduleScan(
                              selected.id,
                              new Date(rescheduleSlot).toISOString(),
                              rescheduleMachine.trim(),
                              rescheduleReason.trim(),
                            ),
                          t("radiology.errReschedule"),
                        )
                      }
                    >
                      {t("radiology.saveNewSlot")}
                    </button>
                  </div>
                </div>
              )}

              {canOperate && (selected.status === "placed" || selected.status === "scheduled") && (
                <div className="space-y-3 border-t border-border pt-4">
                  <p className="text-sm font-medium text-danger">{t("radiology.cancelScanTitle")}</p>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t("radiology.cancellationReason")}</span>
                    <textarea
                      minLength={5}
                      maxLength={500}
                      rows={2}
                      className="w-full rounded-md border border-border px-3 py-2"
                      value={cancelReason}
                      onChange={(event) => setCancelReason(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={busy || cancelReason.trim().length < 5}
                    className="rounded-md border border-danger px-4 py-2 text-sm text-danger disabled:opacity-50"
                    onClick={() =>
                      void run(
                        () => cancelScan(selected.id, cancelReason.trim()),
                        t("radiology.errCancel"),
                      )
                    }
                  >
                    {t("radiology.cancelScanButton")}
                  </button>
                </div>
              )}

              {(selected.status === "scanned" ||
                selected.status === "reporting" ||
                selected.status === "released") && (
                <div className="space-y-3">
                  <p className="text-sm font-medium">
                    {selected.status === "scanned" ? t("radiology.ui.draftReport") : t("radiology.ui.report")}
                  </p>

                  {!canReport ? (
                    <>
                      {selected.status === "scanned" ? (
                        <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
                          {t("radiology.ui.awaitingADoctorSReportAnd")}
                        </p>
                      ) : (
                        <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3 text-sm">
                          {selected.status === "reporting" && (
                            <p className="text-xs text-muted-foreground">
                              {t("radiology.ui.awaitingADoctorSReportAnd")}
                            </p>
                          )}
                          <div>
                            <p className="text-xs font-medium text-muted-foreground">{t("radiology.ui.findings")}</p>
                            <p className="mt-1 whitespace-pre-wrap break-words text-foreground">
                              {findings || "—"}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs font-medium text-muted-foreground">{t("radiology.ui.impression")}</p>
                            <p className="mt-1 whitespace-pre-wrap break-words text-foreground">
                              {impression || "—"}
                            </p>
                          </div>
                          {isCriticalFinding && (
                            <p className="text-xs font-semibold text-red-700 dark:text-red-400">
                              {t("radiology.ui.criticalFindingFlag")}
                            </p>
                          )}
                        </div>
                      )}

                      {canOperate && selected.status !== "released" && (
                        <div className="space-y-3 border-t border-border pt-3">
                          <label className="block space-y-1 text-sm">
                            <span className="text-muted-foreground">{t("radiology.ui.pacsStudyUid")}</span>
                            <input
                              className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs"
                              value={pacsStudyUid}
                              onChange={(e) => setPacsStudyUid(e.target.value)}
                              placeholder={t("radiology.ui.optionalDicomStudyInstanceUid")}
                            />
                          </label>
                          <label className="block space-y-1 text-sm">
                            <span className="text-muted-foreground">{t("radiology.ui.radiationDose")}</span>
                            <input
                              className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                              value={radiationDose}
                              onChange={(e) => setRadiationDose(e.target.value)}
                              placeholder={t("radiology.ui.radiationDosePlaceholder")}
                            />
                          </label>
                          <label className="flex items-center gap-2 text-xs font-medium text-foreground">
                            <input
                              type="checkbox"
                              checked={contrastUsed}
                              onChange={(e) => setContrastUsed(e.target.checked)}
                            />
                            {t("radiology.ui.contrastUsed")}
                          </label>
                          <button
                            type="button"
                            disabled={busy}
                            className="h-9 rounded-md border border-border bg-card px-3.5 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50"
                            onClick={() =>
                              void run(
                                async () => {
                                  await updateScanPacsMetadata(selected.id, {
                                    pacs_study_uid: pacsStudyUid,
                                    contrast_used: contrastUsed,
                                    radiation_dose: radiationDose,
                                  });
                                  toast.success(t("radiology.ui.pacsSaved"));
                                },
                                t("radiology.ui.errSavePacs"),
                              )
                            }
                          >
                            {t("radiology.ui.savePacsUid")}
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      {selected.status === "released" && (
                        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                          {t("radiology.ui.finalizedNotice")}
                        </p>
                      )}
                      {selected.status !== "released" && (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-muted-foreground">{t("radiology.ui.templateLabel")}</span>
                          {REPORT_TEMPLATES.map((tpl) => (
                            <button
                              key={tpl.id}
                              type="button"
                              onClick={() => {
                                setFindings(tpl.findings);
                                setImpression(tpl.impression);
                              }}
                              className="rounded-md border border-border px-2 py-0.5 text-xs hover:bg-muted"
                            >
                              {tpl.label}
                            </button>
                          ))}
                        </div>
                      )}
                      <label className="block space-y-1 text-sm">
                        <span className="text-muted-foreground">{t("radiology.ui.findings")}</span>
                        <textarea
                          rows={5}
                          className="w-full rounded-md border border-border bg-background px-3 py-2 disabled:cursor-not-allowed disabled:bg-muted/40 disabled:text-foreground/80"
                          value={findings}
                          onChange={(e) => setFindings(e.target.value)}
                          disabled={selected.status === "released"}
                        />
                      </label>
                      <label className="block space-y-1 text-sm">
                        <span className="text-muted-foreground">{t("radiology.ui.impression")}</span>
                        <textarea
                          rows={3}
                          className="w-full rounded-md border border-border bg-background px-3 py-2 disabled:cursor-not-allowed disabled:bg-muted/40 disabled:text-foreground/80"
                          value={impression}
                          onChange={(e) => setImpression(e.target.value)}
                          disabled={selected.status === "released"}
                        />
                      </label>
                      <label className="flex items-center gap-2 text-xs font-medium text-red-700 dark:text-red-400">
                        <input
                          type="checkbox"
                          checked={isCriticalFinding}
                          onChange={(e) => setIsCriticalFinding(e.target.checked)}
                          disabled={selected.status === "released"}
                        />
                        {t("radiology.ui.criticalFindingFlag")}
                      </label>
                      <label className="block space-y-1 text-sm">
                        <span className="text-muted-foreground">{t("radiology.ui.pacsStudyUid")}</span>
                        <input
                          className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs disabled:cursor-not-allowed disabled:bg-muted/40"
                          value={pacsStudyUid}
                          onChange={(e) => setPacsStudyUid(e.target.value)}
                          disabled={selected.status === "released"}
                          placeholder={t("radiology.ui.optionalDicomStudyInstanceUid")}
                        />
                      </label>

                      {selected.status === "scanned" && (
                        <button
                          type="button"
                          disabled={busy || !findings.trim() || !impression.trim()}
                          className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-white disabled:opacity-50"
                          onClick={() =>
                            void run(
                              () =>
                                draftRadiologyReport(
                                  selected.id,
                                  findings,
                                  impression,
                                  pacsStudyUid,
                                  isCriticalFinding,
                                ),
                              t("radiology.errDraft"),
                            )
                          }
                        >
                          {t("radiology.savePreliminary")}
                        </button>
                      )}

                      {selected.status === "reporting" && (
                        <button
                          type="button"
                          disabled={busy}
                          className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-white disabled:opacity-50"
                          onClick={() =>
                            void run(
                              () =>
                                signOffRadiologyReport(
                                  selected.id,
                                  findings,
                                  impression,
                                  isCriticalFinding,
                                ),
                              t("radiology.errSignOff"),
                            )
                          }
                        >
                          {t("radiology.signOffFinal")}
                        </button>
                      )}

                      {selected.status === "released" && (
                        <div className="space-y-3 border-t border-border pt-3">
                          {!amending ? (
                            <button
                              type="button"
                              className="h-9 rounded-md border border-primary px-3.5 text-sm font-medium text-primary hover:bg-primary/5"
                              onClick={() => {
                                setAmendFindings(findings);
                                setAmendImpression(impression);
                                setAmendCritical(isCriticalFinding);
                                setAmendReason("");
                                setAmending(true);
                              }}
                            >
                              {t("radiology.ui.openAddendum")}
                            </button>
                          ) : (
                            <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
                              <p className="text-xs font-semibold text-foreground">{t("radiology.ui.addendumTitle")}</p>
                              <label className="block space-y-1 text-sm">
                                <span className="text-muted-foreground">{t("radiology.ui.findings")}</span>
                                <textarea
                                  rows={4}
                                  className="w-full rounded-md border border-border bg-background px-3 py-2"
                                  value={amendFindings}
                                  onChange={(e) => setAmendFindings(e.target.value)}
                                />
                              </label>
                              <label className="block space-y-1 text-sm">
                                <span className="text-muted-foreground">{t("radiology.ui.impression")}</span>
                                <textarea
                                  rows={2}
                                  className="w-full rounded-md border border-border bg-background px-3 py-2"
                                  value={amendImpression}
                                  onChange={(e) => setAmendImpression(e.target.value)}
                                />
                              </label>
                              <label className="flex items-center gap-2 text-xs font-medium text-red-700 dark:text-red-400">
                                <input
                                  type="checkbox"
                                  checked={amendCritical}
                                  onChange={(e) => setAmendCritical(e.target.checked)}
                                />
                                {t("radiology.ui.criticalFindingFlag")}
                              </label>
                              <input
                                minLength={5}
                                maxLength={500}
                                className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                                placeholder={t("radiology.ui.addendumReasonPlaceholder")}
                                value={amendReason}
                                onChange={(e) => setAmendReason(e.target.value)}
                              />
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={busy || amendReason.trim().length < 5}
                                  className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-white disabled:opacity-50"
                                  onClick={() =>
                                    void run(
                                      async () => {
                                        await amendRadiologyReport(
                                          selected.id,
                                          amendReason,
                                          amendFindings,
                                          amendImpression,
                                          amendCritical,
                                        );
                                        setAmendReason("");
                                        setAmending(false);
                                      },
                                      t("radiology.errAmend"),
                                    )
                                  }
                                >
                                  {t("radiology.ui.saveAddendum")}
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  className="h-9 rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
                                  onClick={() => {
                                    setAmendReason("");
                                    setAmending(false);
                                  }}
                                >
                                  {t("common.cancel")}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {reports.length > 0 && (
                <div className="border-t border-border pt-4">
                  <p className="text-sm font-medium">{t("radiology.ui.versions")}</p>
                  <ul className="mt-2 space-y-1">
                    {reports.map((report) => (
                      <li key={report.id} className="text-xs text-muted-foreground">
                        v{report.version} · {report.status}
                        {report.is_current ? " · current" : " · superseded"}
                        {report.tat_minutes != null ? ` · TAT ${report.tat_minutes}m` : ""}
                      </li>
                    ))}
                  </ul>
                  {currentReport && !currentReport.is_current && (
                    <p className="mt-2 text-xs text-warning">{t("radiology.ui.youAreViewingASupersededVersion")}</p>
                  )}
                </div>
              )}

              {(selected.status === "reporting" || selected.status === "released") && (
                <div className="border-t border-border pt-4">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">{t("radiology.fhirBundleTitle")}</p>
                    <button
                      type="button"
                      className="text-xs underline"
                      disabled={fhirLoading}
                      onClick={() => void loadFhir()}
                    >
                      {fhirLoading ? t("common.loading") : t("common.refresh")}
                    </button>
                  </div>
                  {fhirError ? (
                    <p className="mt-2 text-xs text-danger">{fhirError}</p>
                  ) : fhirBundle ? (
                    <pre className="mt-2 max-h-48 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
                      {JSON.stringify(fhirBundle, null, 2)}
                    </pre>
                  ) : fhirLoading ? (
                    <p className="mt-2 text-xs text-muted-foreground">{t("radiology.loadingFhirBundle")}</p>
                  ) : null}
                </div>
              )}

              <div className="border-t border-border pt-4">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-1.5">
                    <ImageIcon className="h-4 w-4 text-primary" />
                    <p className="text-sm font-medium">{t("radiology.dicomAttachments")}</p>
                    <span className="text-xs text-muted-foreground">({attachments.length})</span>
                  </div>
                  <label className={`flex items-center gap-1 text-xs bg-primary text-primary-foreground px-2.5 py-1 rounded cursor-pointer hover:bg-primary/90 transition-colors ${uploadingFile ? "opacity-50 pointer-events-none" : ""}`}>
                    <FileUp className="h-3.5 w-3.5" />
                    <span>{uploadingFile ? t("radiology.uploading") : t("radiology.uploadFile")}</span>
                    <input
                      type="file"
                      className="hidden"
                      onChange={(e) => void handleFileUpload(e)}
                      disabled={uploadingFile}
                    />
                  </label>
                </div>

                {attachmentError && (
                  <p className="mb-2 text-xs text-danger">{attachmentError}</p>
                )}

                {attachmentsLoading ? (
                  <p className="text-xs text-muted-foreground">{t("radiology.loadingAttachments")}</p>
                ) : attachments.length === 0 ? (
                  <p className="text-xs text-muted-foreground italic">
                    {t("radiology.noDicomAttachments")}
                  </p>
                ) : (
                  <div className="space-y-2 mt-2">
                    {attachments.map((att) => (
                      <div
                        key={att.id}
                        className="flex items-center justify-between gap-2 rounded border border-border bg-card p-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-foreground">{att.file_name}</p>
                          <div className="flex items-center gap-2 text-[11px] text-muted-foreground mt-0.5">
                            <span>{t("radiology.ui.valueKb", { value: (att.file_size_bytes / 1024).toFixed(1) })}</span>
                            <span>•</span>
                            <span className="truncate max-w-[120px]">{att.mime_type}</span>
                            <span>•</span>
                            <span className="font-mono text-[10px]" title={`SHA-256: ${att.checksum_sha256}`}>{t("radiology.ui.shaValue", { value: att.checksum_sha256.slice(0, 8) })}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDownloadAttachment(att)}
                          className="flex items-center gap-1 rounded bg-secondary px-2 py-1 text-xs text-secondary-foreground hover:bg-secondary/80"
                          title={t("radiology.ui.downloadAttachment")}
                        >
                          <Download className="h-3 w-3" />
                          <span>{t("radiology.ui.get")}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {selected.pacs_study_uid && (
                <p className="border-t border-border pt-4 break-all font-mono text-xs text-muted-foreground">{t("radiology.ui.pacsStudyUidPacsStudyUid", { pacs_study_uid: selected.pacs_study_uid })}</p>
              )}
            </>
          )}
        </section>
      </div>
    </PageShell>
  );
}

export default function RadiologyPage() {
  return (
    <ModuleCapabilityGate module="radiology">
      <RadiologyPageContent />
    </ModuleCapabilityGate>
  );
}
