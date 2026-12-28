"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Filter,
  Package,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  User,
  X,
} from "lucide-react";

import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { PageHeading } from "@/components/common/PageHeading";
import {
  createPharmacyReturn,
  listPatientDispensedItems,
  listPharmacyReturns,
  listReturnWards,
  listWardIssuedItems,
} from "@/features/pharmacy/api";
import { toast } from "@/components/ui";
import type {
  PharmacyReturn,
  PharmacyReturnCreateInput,
  ReturnWard,
} from "@/features/pharmacy/types";
import { searchPatients } from "@/features/receptionist/api";
import type { PatientSearchResult } from "@/features/receptionist/types";
import { ApiError, formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/format-quantity";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";
import { useRetryKey } from "@/lib/useRetryKey";

/** One line the pharmacy can take back, whoever it went out to. */
interface ReturnableLine {
  key: string;
  dispense_id?: string;
  item_id: string;
  item_name: string;
  batch_id: string | null;
  batch_number: string | null;
  expiry_date: string | null;
  given: string;
  returnable: string;
  given_at: string;
}

async function linesFor(source: { patientId: string } | { wardId: string }): Promise<ReturnableLine[]> {
  if ("wardId" in source) {
    const { items } = await listWardIssuedItems(source.wardId);
    return items.map((i) => ({
      key: `${i.item_id}:${i.batch_id}`,
      item_id: i.item_id,
      item_name: i.item_name,
      batch_id: i.batch_id,
      batch_number: i.batch_number,
      expiry_date: i.expiry_date,
      given: i.issued_quantity,
      returnable: i.returnable_quantity,
      given_at: i.last_issued_at,
    }));
  }
  const { items } = await listPatientDispensedItems(source.patientId);
  return items.map((i) => ({
    key: `${i.dispense_id}:${i.item_id}:${i.batch_id ?? "none"}`,
    dispense_id: i.dispense_id,
    item_id: i.item_id,
    item_name: i.item_name,
    batch_id: i.batch_id,
    batch_number: i.batch_number,
    expiry_date: i.expiry_date,
    given: i.dispensed_quantity,
    returnable: i.returnable_quantity,
    given_at: i.dispensed_at,
  }));
}

function DispositionBadge({ disposition }: { disposition: string }) {
  const { t } = useLocale();
  if (disposition === "resalable") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success-muted px-2.5 py-0.5 text-xs font-medium text-success">
        <CheckCircle2 className="h-3 w-3" />
        {t("pharmacy.returns.badge.resalable")}
      </span>
    );
  }
  if (disposition === "quarantine") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-muted px-2.5 py-0.5 text-xs font-medium text-warning">
        <ShieldAlert className="h-3 w-3" />
        {t("pharmacy.returns.badge.quarantine")}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-danger-muted px-2.5 py-0.5 text-xs font-medium text-danger">
      <AlertTriangle className="h-3 w-3" />
      {t("pharmacy.returns.badge.scrapped", {
        disposition: disposition.charAt(0).toUpperCase() + disposition.slice(1),
      })}
    </span>
  );
}

const DISPOSITION_FILTERS: { id: string; labelKey: MessageKey }[] = [
  { id: "all", labelKey: "pharmacy.returns.disposition.all" },
  { id: "resalable", labelKey: "pharmacy.returns.disposition.resalable" },
  { id: "quarantine", labelKey: "pharmacy.returns.disposition.quarantine" },
  { id: "damaged", labelKey: "pharmacy.returns.disposition.damaged" },
  { id: "expired", labelKey: "pharmacy.returns.disposition.expired" },
];

function PharmacyReturnsContent() {
  const { locale, t, localizeField } = useLocale();
  const [returns, setReturns] = useState<PharmacyReturn[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterDisposition, setFilterDisposition] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Form Fields
  const [patientSearch, setPatientSearch] = useState("");
  const [patientMatches, setPatientMatches] = useState<PatientSearchResult[]>([]);
  const [selectedPatient, setSelectedPatient] = useState<PatientSearchResult | null>(null);

  const [source, setSource] = useState<"patient" | "ward">("patient");
  const [wards, setWards] = useState<ReturnWard[] | null>(null);
  const [wardsFailed, setWardsFailed] = useState(false);
  const [wardId, setWardId] = useState("");

  const [lines, setLines] = useState<ReturnableLine[]>([]);
  const [linesLoading, setLinesLoading] = useState(false);
  const [linesFailed, setLinesFailed] = useState(false);
  const [lineKey, setLineKey] = useState<string>("");
  const [quantity, setQuantity] = useState<string>("1");
  const [reason, setReason] = useState<string>("");
  const [disposition, setDisposition] = useState<"resalable" | "quarantine" | "damaged" | "expired">("resalable");

  const retry = useRetryKey();

  const line = useMemo(() => lines.find((l) => l.key === lineKey) ?? null, [lines, lineKey]);
  const ward = wards?.find((w) => w.id === wardId) ?? null;
  const fromId = source === "patient" ? (selectedPatient?.id ?? "") : wardId;

  const loadReturns = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listPharmacyReturns({
        disposition: filterDisposition !== "all" ? filterDisposition : undefined,
      });
      setReturns(res.items);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("pharmacy.errLoadReturns"));
      setReturns([]);
    } finally {
      setLoading(false);
    }
  }, [filterDisposition]);

  useEffect(() => {
    void loadReturns();
  }, [loadReturns]);

  // Patient live search
  useEffect(() => {
    const term = patientSearch.trim();
    if (!term || selectedPatient) {
      setPatientMatches([]);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await searchPatients({ full_name: term });
        setPatientMatches(res.items);
      } catch {
        setPatientMatches([]);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [patientSearch, selectedPatient]);

  const loadWards = useCallback(async () => {
    setWardsFailed(false);
    try {
      setWards(await listReturnWards());
    } catch {
      setWardsFailed(true);
    }
  }, []);

  useEffect(() => {
    if (isModalOpen && source === "ward" && wards === null) void loadWards();
  }, [isModalOpen, source, wards, loadWards]);

  // What this patient was dispensed, or this ward was issued, and still holds.
  useEffect(() => {
    setLines([]);
    setLineKey("");
    setLinesFailed(false);
    if (!fromId) {
      setLinesLoading(false);
      return;
    }
    let cancelled = false;
    setLinesLoading(true);
    linesFor(source === "ward" ? { wardId: fromId } : { patientId: fromId })
      .then((found) => {
        if (cancelled) return;
        setLines(found);
        if (found.length === 1) setLineKey(found[0].key);
      })
      .catch(() => {
        if (!cancelled) setLinesFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLinesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [source, fromId]);

  function handleSelectPatient(pat: PatientSearchResult) {
    setSelectedPatient(pat);
    setPatientSearch(`${pat.full_name} (${pat.uhid ?? t("pharmacy.returns.noUhid")})`);
    setFormError(null);
    setPatientMatches([]);
  }

  function resetForm() {
    setSelectedPatient(null);
    setPatientSearch("");
    setPatientMatches([]);
    setSource("patient");
    setWardId("");
    setQuantity("1");
    setReason("");
    setDisposition("resalable");
    setFormError(null);
  }

  async function handleCreateReturn(e: React.FormEvent) {
    e.preventDefault();
    if (!fromId) {
      // A typed name looks like a chosen patient, so say what is missing.
      setFormError(
        source === "ward"
          ? t("pharmacy.returns.errSelectWard")
          : patientSearch.trim()
            ? t("pharmacy.returns.errPickPatientFromList")
            : translate("pharmacy.msg.pleaseSelectAPatient"),
      );
      return;
    }
    if (!line) {
      setFormError(translate("pharmacy.msg.pleaseSelectAMedicine"));
      return;
    }
    if (disposition === "resalable" && !line.batch_id) {
      setFormError(t("pharmacy.returns.errBatchRequiredResalable"));
      return;
    }
    const qtyNum = Number(quantity);
    if (isNaN(qtyNum) || qtyNum <= 0) {
      setFormError(translate("pharmacy.msg.quantityMustBeAPositiveNumber"));
      return;
    }
    if (qtyNum > Number(line.returnable)) {
      setFormError(
        t("pharmacy.returns.errExceedsReturnable", {
          max: formatQuantity(line.returnable),
        }),
      );
      return;
    }
    if (!reason.trim()) {
      setFormError(translate("pharmacy.msg.pleaseSpecifyAReasonForReturn"));
      return;
    }

    setSubmitting(true);
    setFormError(null);
    try {
      const payload: PharmacyReturnCreateInput = {
        ...(source === "ward" ? { ward_id: fromId } : { patient_id: fromId, dispense_id: line.dispense_id }),
        item_id: line.item_id,
        batch_id: line.batch_id,
        quantity: quantity.trim(),
        return_reason: reason.trim(),
        disposition,
      };
      await createPharmacyReturn(payload, retry.keyFor(payload));
      retry.saved();
      toast.success(t("pharmacy.returns.saved", { qty: formatQuantity(quantity), item: line.item_name }));
      setIsModalOpen(false);
      resetForm();
      await loadReturns();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("pharmacy.errRecordReturn"));
    } finally {
      setSubmitting(false);
    }
  }

  const filteredReturns = useMemo(() => {
    let list = returns;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (r) =>
          (r.item_name && r.item_name.toLowerCase().includes(q)) ||
          (r.batch_number && r.batch_number.toLowerCase().includes(q)) ||
          r.return_reason.toLowerCase().includes(q) ||
          [r.patient_name, r.patient_uhid, r.ward_name, r.ward_name_hi].some((v) => v?.toLowerCase().includes(q)),
      );
    }
    return list;
  }, [returns, searchQuery]);

  const metrics = useMemo(() => {
    const total = returns.length;
    const resalable = returns.filter((r) => r.disposition === "resalable").length;
    const quarantine = returns.filter((r) => r.disposition === "quarantine").length;
    const scrap = returns.filter((r) => r.disposition === "damaged" || r.disposition === "expired").length;
    return { total, resalable, quarantine, scrap };
  }, [returns]);

  return (
    <main className="space-y-6 p-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <RotateCcw className="h-6 w-6 text-primary" />
            <PageHeading titleKey="pharmacy.returnsTitle" titleClassName="text-2xl font-bold tracking-tight" />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{t("pharmacy.returns.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadReturns()}
            className="rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted"
          >
            {t("common.refresh")}
          </button>
          <button
            type="button"
            onClick={() => {
              resetForm();
              setIsModalOpen(true);
            }}
            className="flex items-center gap-1.5 rounded-md bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground shadow hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" />
            {t("pharmacy.returns.processReturn")}
          </button>
        </div>
      </div>

      {/* Metrics Row */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
        <div className="rounded-lg border border-border bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground uppercase">{t("pharmacy.returns.totalReturns")}</p>
          <p className="mt-1 text-2xl font-bold">{metrics.total}</p>
        </div>
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground uppercase">{t("pharmacy.returns.restocked")}</p>
            <CheckCircle2 className="h-4 w-4 text-success" />
          </div>
          <p className="mt-1 text-2xl font-bold text-success">{metrics.resalable}</p>
        </div>
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground uppercase">{t("pharmacy.returns.quarantined")}</p>
            <ShieldAlert className="h-4 w-4 text-warning" />
          </div>
          <p className="mt-1 text-2xl font-bold text-warning">{metrics.quarantine}</p>
        </div>
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground uppercase">{t("pharmacy.returns.scrappedExpired")}</p>
            <AlertTriangle className="h-4 w-4 text-danger" />
          </div>
          <p className="mt-1 text-2xl font-bold text-danger">{metrics.scrap}</p>
        </div>
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Filter className="h-4 w-4 text-muted-foreground" />
          <span className="text-xs font-medium text-muted-foreground">{t("pharmacy.returns.filterByDisposition")}</span>
          <div className="flex flex-wrap gap-1">
            {DISPOSITION_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilterDisposition(f.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  filterDisposition === f.id
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground hover:text-foreground"
                }`}
              >
                {t(f.labelKey)}
              </button>
            ))}
          </div>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            placeholder={t("pharmacy.returns.searchPlaceholder")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full rounded-md border border-input bg-background pl-8 pr-3 py-1.5 text-xs placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>

      {/* Returns Table */}
      <div className="rounded-lg border border-border bg-card overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-sm text-muted-foreground">{t("pharmacy.returns.loading")}</div>
        ) : error ? (
          <div className="p-8 text-center text-sm text-danger">{error}</div>
        ) : filteredReturns.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {t("pharmacy.returns.empty")}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs font-medium text-muted-foreground">
                <tr>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.dateTime")}</th>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.medicine")}</th>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.batch")}</th>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.qty")}</th>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.disposition")}</th>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.reason")}</th>
                  <th className="px-4 py-3">{t("pharmacy.returns.col.status")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredReturns.map((item) => (
                  <tr key={item.id} className="hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {formatDateTime(item.created_at, undefined, locale)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-foreground">
                        {item.item_name ?? <span className="font-mono text-xs">{item.item_id.slice(0, 8)}…</span>}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {item.ward_id
                          ? t("pharmacy.returns.fromWard", { ward: localizeField(item.ward_name ?? "", item.ward_name_hi) })
                          : [item.patient_name, item.patient_uhid].filter(Boolean).join(" · ")}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">
                      {item.batch_number ?? (item.batch_id ? item.batch_id.slice(0, 8) + "…" : "—")}
                    </td>
                    <td className="px-4 py-3 font-semibold text-foreground tabular-nums">
                      {formatQuantity(item.quantity)}
                    </td>
                    <td className="px-4 py-3">
                      <DispositionBadge disposition={item.disposition} />
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground max-w-xs truncate" title={item.return_reason}>
                      {item.return_reason}
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground uppercase font-mono">
                        {item.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Process Return Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="relative w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-2xl">
            <button
              type="button"
              onClick={() => setIsModalOpen(false)}
              className="absolute right-4 top-4 text-muted-foreground hover:text-foreground"
            >
              <X className="h-5 w-5" />
            </button>

            <div className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-primary" />
              <h2 className="text-lg font-semibold">{t("pharmacy.returns.modal.title")}</h2>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t("pharmacy.returns.modal.hint")}</p>

            <form onSubmit={handleCreateReturn} className="mt-4 space-y-4">
              {/* Who the medicine came back from */}
              <fieldset>
                <legend className="block text-xs font-medium text-foreground">{t("pharmacy.returns.modal.from")}</legend>
                <div className="mt-1 inline-flex rounded-md border border-input p-0.5 text-xs">
                  {(["patient", "ward"] as const).map((option) => (
                    <label
                      key={option}
                      className={`cursor-pointer rounded px-3 py-1 font-medium focus-within:ring-2 focus-within:ring-ring ${
                        source === option ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <input
                        type="radio"
                        name="return-source"
                        className="sr-only"
                        checked={source === option}
                        onChange={() => {
                          setSource(option);
                          setFormError(null);
                        }}
                      />
                      {t(option === "ward" ? "pharmacy.returns.modal.sourceWard" : "common.patient")}
                    </label>
                  ))}
                </div>
              </fieldset>

              {source === "ward" ? (
                <div>
                  <label htmlFor="return-ward" className="block text-xs font-medium text-foreground">
                    {t("pharmacy.returns.modal.sourceWard")} <span className="text-danger">*</span>
                  </label>
                  {wardsFailed ? (
                    <p role="alert" className="mt-1 text-xs text-danger">
                      {t("pharmacy.returns.wardsFailed")}{" "}
                      <button type="button" className="underline" onClick={() => void loadWards()}>
                        {t("common.retry")}
                      </button>
                    </p>
                  ) : (
                    <select
                      id="return-ward"
                      value={wardId}
                      onChange={(e) => {
                        setWardId(e.target.value);
                        setFormError(null);
                      }}
                      disabled={wards === null}
                      className="mt-1 w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                    >
                      <option value="">
                        {wards === null ? t("common.loading") : t("pharmacy.returns.modal.selectWard")}
                      </option>
                      {wards?.map((w) => (
                        <option key={w.id} value={w.id}>
                          {[localizeField(w.name, w.name_hi), localizeField(w.department_name ?? "", w.department_name_hi)]
                            .filter(Boolean)
                            .join(" · ")}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ) : (
              <div>
                <label htmlFor="return-patient" className="block text-xs font-medium text-foreground">
                  {t("common.patient")} <span className="text-danger">*</span>
                </label>
                <div className="relative mt-1">
                  <User className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <input
                    id="return-patient"
                    type="text"
                    autoComplete="off"
                    placeholder={t("pharmacy.returns.modal.patientSearch")}
                    value={patientSearch}
                    onChange={(e) => {
                      setPatientSearch(e.target.value);
                      if (selectedPatient) setSelectedPatient(null);
                    }}
                    className="w-full rounded-md border border-input bg-background pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                    required
                  />
                  {patientMatches.length > 0 && !selectedPatient && (
                    <div className="absolute z-10 mt-1 max-h-40 w-full overflow-auto rounded-md border border-border bg-popover p-1 shadow-lg text-xs">
                      {patientMatches.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => handleSelectPatient(p)}
                          className="w-full text-left px-2 py-1.5 hover:bg-muted rounded text-foreground flex justify-between"
                        >
                          <span className="font-medium">{p.full_name}</span>
                          <span className="text-muted-foreground font-mono">
                            {p.uhid ?? t("pharmacy.returns.noUhid")}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {selectedPatient && (
                  <p className="mt-1 text-[11px] text-success">
                    {t("pharmacy.returns.modal.selectedPatient", {
                      name: selectedPatient.full_name,
                      uhid: selectedPatient.uhid ?? t("pharmacy.returns.noUhid"),
                    })}
                  </p>
                )}
                {!selectedPatient && patientSearch.trim() && (
                  <p className="mt-1 text-[11px] text-muted-foreground">{t("pharmacy.returns.pickFromList")}</p>
                )}
              </div>
              )}

              {/* Dispensed Medicine Selection */}
              <div>
                <label className="block text-xs font-medium text-foreground">
                  {t("pharmacy.returns.col.medicine")} <span className="text-danger">*</span>
                </label>
                {!fromId ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(source === "ward" ? "pharmacy.returns.selectWardFirst" : "pharmacy.returns.selectPatientFirst")}
                  </p>
                ) : linesLoading ? (
                  <p className="mt-1 text-xs text-muted-foreground">{t("common.loading")}</p>
                ) : linesFailed ? (
                  <p role="alert" className="mt-1 text-xs text-danger">
                    {t("pharmacy.returns.linesFailed")}
                  </p>
                ) : lines.length === 0 ? (
                  <p className="mt-1 rounded-md border border-warning/30 bg-warning-muted/40 px-2.5 py-2 text-xs text-warning">
                    {t(
                      source === "patient"
                        ? "pharmacy.returns.noDispensedItems"
                        : ward?.department_name
                          ? "pharmacy.returns.noIssuedItems"
                          : "pharmacy.returns.wardWithoutDepartment",
                    )}
                  </p>
                ) : (
                  <div className="relative mt-1">
                    <Package className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <select
                      aria-label={t("pharmacy.returns.col.medicine")}
                      value={lineKey}
                      onChange={(e) => setLineKey(e.target.value)}
                      className="w-full rounded-md border border-input bg-background pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                      required
                    >
                      <option value="">{t("pharmacy.returns.selectDispensedPlaceholder")}</option>
                      {lines.map((l) => (
                        <option key={l.key} value={l.key}>
                          {l.item_name}
                          {l.batch_number ? ` · ${l.batch_number}` : ""}
                          {l.expiry_date ? ` (${formatDate(l.expiry_date, locale)})` : ""}
                          {` · ${t("pharmacy.returns.returnableQty", { qty: formatQuantity(l.returnable) })}`}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {line && (
                  <p className="mt-1 text-[11px] text-success">
                    {t(source === "ward" ? "pharmacy.returns.issuedSummary" : "pharmacy.returns.dispensedSummary", {
                      dispensed: formatQuantity(line.given),
                      returnable: formatQuantity(line.returnable),
                      date: formatDateTime(line.given_at, undefined, locale),
                    })}
                  </p>
                )}
              </div>

              {/* Quantity */}
              <div>
                <label className="block text-xs font-medium text-foreground">
                  {t("pharmacy.returns.modal.returnedQty")} <span className="text-danger">*</span>
                </label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  value={quantity}
                  onChange={(e) => setQuantity(e.target.value)}
                  className="mt-1 w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                  required
                />
              </div>

              {/* Disposition */}
              <div>
                <label className="block text-xs font-medium text-foreground">
                  {t("pharmacy.returns.col.disposition")} <span className="text-danger">*</span>
                </label>
                <div className="mt-1 grid grid-cols-2 gap-2 text-xs">
                  <label
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border p-2.5 transition-colors ${
                      disposition === "resalable"
                        ? "border-success bg-success-muted text-success"
                        : "border-border hover:bg-muted/40"
                    }`}
                  >
                    <input
                      type="radio"
                      name="disposition"
                      value="resalable"
                      checked={disposition === "resalable"}
                      onChange={() => setDisposition("resalable")}
                      className="hidden"
                    />
                    <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
                    <div>
                      <p className="font-semibold">{t("pharmacy.returns.disposition.resalable")}</p>
                      <p className="text-[10px] opacity-80">
                        {t("pharmacy.returns.disposition.restockHint")}
                      </p>
                    </div>
                  </label>

                  <label
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border p-2.5 transition-colors ${
                      disposition === "quarantine"
                        ? "border-warning bg-warning-muted text-warning"
                        : "border-border hover:bg-muted/40"
                    }`}
                  >
                    <input
                      type="radio"
                      name="disposition"
                      value="quarantine"
                      checked={disposition === "quarantine"}
                      onChange={() => setDisposition("quarantine")}
                      className="hidden"
                    />
                    <ShieldAlert className="h-4 w-4 flex-shrink-0" />
                    <div>
                      <p className="font-semibold">{t("pharmacy.returns.disposition.quarantine")}</p>
                      <p className="text-[10px] opacity-80">
                        {t("pharmacy.returns.disposition.quarantineHint")}
                      </p>
                    </div>
                  </label>

                  <label
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border p-2.5 transition-colors ${
                      disposition === "damaged"
                        ? "border-danger bg-danger-muted text-danger"
                        : "border-border hover:bg-muted/40"
                    }`}
                  >
                    <input
                      type="radio"
                      name="disposition"
                      value="damaged"
                      checked={disposition === "damaged"}
                      onChange={() => setDisposition("damaged")}
                      className="hidden"
                    />
                    <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                    <div>
                      <p className="font-semibold">{t("pharmacy.returns.disposition.damaged")}</p>
                      <p className="text-[10px] opacity-80">
                        {t("pharmacy.returns.disposition.damagedHint")}
                      </p>
                    </div>
                  </label>

                  <label
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border p-2.5 transition-colors ${
                      disposition === "expired"
                        ? "border-danger bg-danger-muted text-danger"
                        : "border-border hover:bg-muted/40"
                    }`}
                  >
                    <input
                      type="radio"
                      name="disposition"
                      value="expired"
                      checked={disposition === "expired"}
                      onChange={() => setDisposition("expired")}
                      className="hidden"
                    />
                    <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                    <div>
                      <p className="font-semibold">{t("pharmacy.returns.disposition.expired")}</p>
                      <p className="text-[10px] opacity-80">
                        {t("pharmacy.returns.disposition.expiredHint")}
                      </p>
                    </div>
                  </label>
                </div>
              </div>

              {/* Reason */}
              <div>
                <label className="block text-xs font-medium text-foreground">
                  {t("pharmacy.returns.modal.reasonLabel")} <span className="text-danger">*</span>
                </label>
                <input
                  type="text"
                  placeholder={t("pharmacy.returns.modal.reasonPlaceholder")}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className="mt-1 w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                  required
                />
              </div>

              {formError && (
                <p role="alert" className="rounded-md border border-danger/20 bg-danger-muted p-2.5 text-xs text-danger">
                  {formError}
                </p>
              )}

              {/* Submit Buttons */}
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  disabled={submitting}
                  className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="rounded-md bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground shadow hover:bg-primary/90 disabled:opacity-50"
                >
                  {submitting
                    ? t("pharmacy.returns.modal.processing")
                    : t("pharmacy.returns.modal.confirmReturn")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </main>
  );
}

export default function PharmacyReturnsPage() {
  return (
    <ModuleCapabilityGate module="pharmacy">
      <PharmacyReturnsContent />
    </ModuleCapabilityGate>
  );
}
