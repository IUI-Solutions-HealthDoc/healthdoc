"use client";

/**
 * Laundry: collect linen from a ward (or a place such as OT), move each batch
 * forward one step, and count it back. The count shows what was condemned and
 * what is missing. Infected linen is flagged at collection and stays flagged.
 */
import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { ApiError, apiErrorCode, formatDateTime, newIdempotencyKey } from "@/lib/api";
import { formatDurationHours } from "@/lib/format-duration";
import { useLocale } from "@/lib/i18n";
import { getWardLocations } from "@/lib/wardLocations";
import { useAuth } from "@/providers/auth-provider";

import {
  LINEN_ITEM_TYPES,
  NEXT_STATUS,
  advanceBatch,
  collectLinen,
  getBatchHistory,
  getLaundrySummary,
  listBatches,
  type BatchEvent,
  type BatchStatus,
  type LaundrySummary,
  type LinenBatch,
  type LinenItemType,
} from "./api";
import { WardStockView } from "./WardStockView";

const BADGE: Record<BatchStatus, string> = {
  collected: "bg-amber-100 text-amber-900",
  washing: "bg-sky-100 text-sky-900",
  ready: "bg-emerald-100 text-emerald-800",
  returned: "bg-slate-100 text-slate-700",
};

/** Blank is zero; anything else must be a whole number. */
function count(value: string): number {
  const n = Number(value.trim() || "0");
  return Number.isInteger(n) && n >= 0 ? n : NaN;
}

export function LaundryBoard() {
  const { t } = useLocale();
  const { user } = useAuth();
  const roles = user?.roles?.length ? user.roles : user?.role ? [user.role] : [];
  const isDepartmentScoped =
    roles.includes("hod") &&
    !roles.some((r) => ["admin", "nurse", "supervisor", "superadmin"].includes(r));

  const [tab, setTab] = useState<"open" | "returned" | "stock" | "summary">("open");
  const [wards, setWards] = useState<{ id: string; name: string }[]>([]);
  const [wardsState, setWardsState] = useState<"loading" | "ready" | "failed">("loading");
  // Raised to make the ward stock table read again.
  const [stockVersion, setStockVersion] = useState(0);
  const [batches, setBatches] = useState<LinenBatch[] | null>(null);
  const [summary, setSummary] = useState<LaundrySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [collecting, setCollecting] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    if (tab === "stock") return; // The ward stock table loads its own ward.
    try {
      if (tab === "summary") {
        setSummary(await getLaundrySummary());
      } else {
        setBatches(await listBatches(tab === "open"));
      }
      setError(null);
    } catch (reason) {
      if (tab === "summary") setSummary(null);
      else setBatches(null);
      setNotice(null);
      setError(reason instanceof ApiError ? reason.message : t("laundry.errLoad"));
    }
  }, [tab, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    getWardLocations()
      .then((list) => {
        setWards(list.map((w) => ({ id: w.ward_id, name: w.ward_name })));
        setWardsState("ready");
      })
      .catch(() => {
        setWards([]);
        setWardsState("failed");
      });
  }, []);

  return (
    <PageShell>
      <PageHeader
        title={t("laundry.title")}
        subtitle={t("laundry.intro")}
        actions={
          <>
          <button
            type="button"
            aria-expanded={collecting}
            aria-controls="collect-linen"
            onClick={() => {
              setNotice(null);
              setCollecting((open) => !open);
            }}
            className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-white"
          >
            {collecting ? t("common.close") : t("laundry.openCollect")}
          </button>
          <RefreshButton
            onClick={() => {
              setNotice(null);
              setStockVersion((version) => version + 1);
              void load();
            }}
            loading={tab !== "stock" && !error && (tab === "summary" ? summary : batches) === null}
          />
          </>
        }
      />
      {collecting ? <CollectForm
        wards={wards}
        isDepartmentScoped={isDepartmentScoped}
        onStartAction={() => setNotice(null)}
        onSaved={(msg) => {
          setError(null);
          setNotice(msg);
          setCollecting(false);
          setStockVersion((version) => version + 1);
          void load();
        }}
      /> : null}
      <div className="flex flex-wrap gap-2 text-sm">
        <button
          type="button"
          onClick={() => {
            setNotice(null);
            setTab("open");
          }}
          className={`h-9 rounded-md px-3 text-sm font-medium ${tab === "open" ? "bg-primary text-white" : "border border-border bg-card hover:bg-muted"}`}
        >
          {t("laundry.openTab")}
        </button>
        <button
          type="button"
          onClick={() => {
            setNotice(null);
            setTab("returned");
          }}
          className={`h-9 rounded-md px-3 text-sm font-medium ${tab === "returned" ? "bg-primary text-white" : "border border-border bg-card hover:bg-muted"}`}
        >
          {t("laundry.returnedTab")}
        </button>
        <button
          type="button"
          onClick={() => {
            setNotice(null);
            setTab("stock");
          }}
          className={`h-9 rounded-md px-3 text-sm font-medium ${tab === "stock" ? "bg-primary text-white" : "border border-border bg-card hover:bg-muted"}`}
        >
          {t("laundry.stockTab")}
        </button>
        <button
          type="button"
          onClick={() => {
            setNotice(null);
            setTab("summary");
          }}
          className={`h-9 rounded-md px-3 text-sm font-medium ${tab === "summary" ? "bg-primary text-white" : "border border-border bg-card hover:bg-muted"}`}
        >
          {t("laundry.summaryTab")}
        </button>
      </div>
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="text-sm text-success" role="status">
          {notice}
        </p>
      ) : null}

      {tab === "stock" ? (
        <WardStockView wards={wards} wardsState={wardsState} version={stockVersion} canEdit={roles.some((r) => ["admin", "hod", "supervisor"].includes(r))} />
      ) : tab === "summary" ? (
        summary === null && !error ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : summary ? (
          <SummaryView summary={summary} />
        ) : null
      ) : (
        <>
          {batches === null && !error ? (
            <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
          ) : null}
          {batches && batches.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("laundry.empty")}</p>
          ) : null}
          {batches && batches.length ? (
            <ul className="space-y-2">
              {batches.map((batch) => (
                <BatchRow
                  key={batch.id}
                  batch={batch}
                  onStartAction={() => setNotice(null)}
                  onChanged={(msg) => {
                    setError(null);
                    setNotice(msg);
                    void load();
                  }}
                />
              ))}
            </ul>
          ) : null}
        </>
      )}
    </PageShell>
  );
}

function SummaryView({ summary }: { summary: LaundrySummary }) {
  const { t } = useLocale();
  const totalCollected = summary.total_collected ?? 0;
  const totalReady = summary.total_ready ?? 0;

  return (
    <div className="space-y-4 text-sm">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.summary.openBatches")}</p>
          <p className="text-lg font-semibold">{summary.total_open_batches}</p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitBatches")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.summary.overdueBatches")}</p>
          <p className={`text-lg font-semibold ${summary.overdue_batches > 0 ? "text-red-700" : ""}`}>
            {summary.overdue_batches}
          </p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitBatches")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.status.collected")}</p>
          <p className="text-lg font-semibold text-amber-800">{totalCollected}</p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitItems")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.summary.inWash")}</p>
          <p className="text-lg font-semibold text-sky-800">{summary.total_in_wash}</p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitItems")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.status.ready")}</p>
          <p className="text-lg font-semibold text-emerald-700">{totalReady}</p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitItems")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.status.returned")}</p>
          <p className="text-lg font-semibold text-emerald-800">{summary.total_returned}</p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitItems")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.condemned")}</p>
          <p className="text-lg font-semibold text-amber-800">{summary.total_condemned}</p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitItems")}</p>
        </div>
        <div className="rounded border border-border p-3">
          <p className="text-xs text-muted-foreground">{t("laundry.summary.missing")}</p>
          <p className={`text-lg font-semibold ${summary.total_missing > 0 ? "text-red-700" : ""}`}>
            {summary.total_missing}
          </p>
          <p className="text-[11px] text-muted-foreground">{t("laundry.summary.unitItems")}</p>
        </div>
      </div>

      {summary.by_ward.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("laundry.summary.empty")}</p>
      ) : (
        <div className="overflow-x-auto rounded border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                <th className="p-2 font-medium">{t("laundry.summary.colWard")}</th>
                <th className="p-2 font-medium">{t("laundry.summary.colOpenBatches")}</th>
                <th className="p-2 font-medium">{t("laundry.summary.colOverdue")}</th>
                <th className="p-2 font-medium">{t("laundry.status.collected")}</th>
                <th className="p-2 font-medium">{t("laundry.summary.inWash")}</th>
                <th className="p-2 font-medium">{t("laundry.status.ready")}</th>
                <th className="p-2 font-medium">{t("laundry.status.returned")}</th>
                <th className="p-2 font-medium">{t("laundry.condemned")}</th>
                <th className="p-2 font-medium">{t("laundry.summary.missing")}</th>
                <th className="p-2 font-medium">{t("laundry.summary.colByItem")}</th>
              </tr>
            </thead>
            <tbody>
              {summary.by_ward.map((w) => (
                <tr key={w.ward_id ?? w.ward_name} className="border-b border-border/50 align-top">
                  <td className="p-2 font-medium">{w.ward_name}</td>
                  <td className="p-2">{w.open_batches}</td>
                  <td className={`p-2 ${w.overdue_batches > 0 ? "font-semibold text-red-700" : ""}`}>
                    {w.overdue_batches}
                  </td>
                  <td className="p-2">{w.collected ?? 0}</td>
                  <td className="p-2">{w.in_wash}</td>
                  <td className="p-2">{w.ready ?? 0}</td>
                  <td className="p-2">{w.returned}</td>
                  <td className="p-2">{w.condemned}</td>
                  <td className={`p-2 ${w.missing > 0 ? "font-semibold text-red-700" : ""}`}>
                    {w.missing}
                  </td>
                  <td className="p-2">
                    <ul className="space-y-1">
                      {w.by_item_type.map((it) => {
                        const parts = [
                          (it.collected ?? 0) > 0 ? `${it.collected} ${t("laundry.status.collected").toLowerCase()}` : null,
                          it.in_wash > 0 ? `${it.in_wash} ${t("laundry.summary.inWash").toLowerCase()}` : null,
                          (it.ready ?? 0) > 0 ? `${it.ready} ${t("laundry.status.ready").toLowerCase()}` : null,
                          it.returned > 0 ? `${it.returned} ${t("laundry.status.returned").toLowerCase()}` : null,
                          it.condemned > 0 ? `${it.condemned} ${t("laundry.condemned").toLowerCase()}` : null,
                          it.missing > 0 ? `${it.missing} ${t("laundry.summary.missing").toLowerCase()}` : null,
                        ].filter(Boolean);
                        return (
                          <li key={it.item_type}>
                            <span className="font-medium">
                              {t(`laundry.item.${it.item_type}` as "laundry.item.other")}
                            </span>
                            {parts.length ? `: ${parts.join(", ")}` : ""}
                          </li>
                        );
                      })}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function CollectForm({
  wards,
  isDepartmentScoped,
  onStartAction,
  onSaved,
}: {
  wards: { id: string; name: string }[];
  isDepartmentScoped: boolean;
  onStartAction: () => void;
  onSaved: (notice: string) => void;
}) {
  const { t } = useLocale();
  const [wardId, setWardId] = useState("");
  const [source, setSource] = useState("");
  const [infected, setInfected] = useState(false);
  const [notes, setNotes] = useState("");
  const [vendorName, setVendorName] = useState("");
  const [challanNumber, setChallanNumber] = useState("");
  const [counts, setCounts] = useState<Partial<Record<LinenItemType, string>>>({});
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Department-scoped HODs collect only from their own department's wards.
  useEffect(() => {
    if (isDepartmentScoped && wards.length > 0 && !wardId) {
      setWardId(wards[0].id);
      setSource("");
    }
  }, [isDepartmentScoped, wards, wardId]);

  const items = LINEN_ITEM_TYPES.map((item_type) => ({ item_type, quantity: count(counts[item_type] ?? "") }))
    .filter((line) => line.quantity !== 0);
  const badItems = items.filter((line) => !Number.isInteger(line.quantity) || line.quantity <= 0);
  // A greyed-out button with no reason left staff guessing (QA Dec 2026), so
  // the button stays live and says what is wrong.
  const problem =
    badItems.length > 0
      ? t("laundry.errWholeNumbers", {
          items: badItems.map((l) => t(`laundry.item.${l.item_type}` as "laundry.item.other")).join(", "),
        })
      : items.length === 0
        ? t("laundry.errNoItems")
        : isDepartmentScoped && !wardId
          ? wards.length === 0
            ? t("laundry.noDepartmentWards")
            : t("laundry.errChooseDepartmentWard")
          : wardId === "" && source.trim() === ""
            ? t("laundry.errChooseWard")
            : null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    onStartAction();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await collectLinen(
        {
          ward_id: wardId || null,
          source: wardId ? null : source.trim() || null,
          is_infected: infected,
          notes: notes.trim() || null,
          vendor_name: vendorName.trim() || null,
          challan_number: challanNumber.trim() || null,
          items,
        },
        key,
      );
      const total = items.reduce((sum, line) => sum + line.quantity, 0);
      setCounts({});
      setInfected(false);
      setNotes("");
      setVendorName("");
      setChallanNumber("");
      setKey(newIdempotencyKey());
      onSaved(t("laundry.collectedNotice", { count: total }));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("laundry.errSave"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form id="collect-linen" onSubmit={submit} noValidate className="space-y-3 rounded border border-border p-4 text-sm">
      <p className="font-medium">{t("laundry.collectTitle")}</p>
      {isDepartmentScoped && wards.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("laundry.noDepartmentWards")}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <label>
          <span className="text-muted-foreground">{t("laundry.ward")}</span>
          <select
            value={wardId}
            onChange={(e) => {
              const nextWard = e.target.value;
              setWardId(nextWard);
              if (nextWard) setSource("");
            }}
            className="mt-1 block rounded-md border border-border px-2 py-1.5"
          >
            {!isDepartmentScoped ? <option value="">{t("laundry.noWard")}</option> : null}
            {isDepartmentScoped && wards.length === 0 ? (
              <option value="">{t("laundry.noDepartmentWardsOption")}</option>
            ) : null}
            {wards.map((ward) => (
              <option key={ward.id} value={ward.id}>
                {ward.name}
              </option>
            ))}
          </select>
        </label>
        {!isDepartmentScoped && wardId === "" ? (
          <label>
            <span className="text-muted-foreground">{t("laundry.source")}</span>
            <input
              value={source}
              onChange={(e) => setSource(e.target.value)}
              maxLength={120}
              className="mt-1 block rounded-md border border-border px-2 py-1.5"
            />
          </label>
        ) : null}
        <label>
          <span className="text-muted-foreground">{t("laundry.vendorLabel")}</span>
          <input
            value={vendorName}
            onChange={(e) => setVendorName(e.target.value)}
            maxLength={120}
            placeholder={t("laundry.vendorPlaceholder")}
            className="mt-1 block rounded-md border border-border px-2 py-1.5"
          />
        </label>
        <label>
          <span className="text-muted-foreground">{t("laundry.challanLabel")}</span>
          <input
            value={challanNumber}
            onChange={(e) => setChallanNumber(e.target.value)}
            maxLength={80}
            placeholder={t("laundry.challanPlaceholder")}
            className="mt-1 block rounded-md border border-border px-2 py-1.5"
          />
        </label>
        <label className="flex items-center gap-2 self-end pb-1">
          <input type="checkbox" checked={infected} onChange={(e) => setInfected(e.target.checked)} />
          {t("laundry.infected")}
        </label>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {LINEN_ITEM_TYPES.map((item) => (
          <label key={item} className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">{t(`laundry.item.${item}` as "laundry.item.other")}</span>
            <input
              inputMode="numeric"
              value={counts[item] ?? ""}
              onChange={(e) => setCounts((c) => ({ ...c, [item]: e.target.value }))}
              className="w-16 rounded-md border border-border px-2 py-1 text-right"
            />
          </label>
        ))}
      </div>
      <label className="block text-xs">
        <span className="text-muted-foreground">{t("laundry.collectionNotesLabel")}</span>
        <input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={500}
          placeholder={t("laundry.collectionNotesPlaceholder")}
          className="mt-1 w-full rounded-md border border-border px-2 py-1.5"
        />
      </label>
      <button
        type="submit"
        disabled={busy}
        className="rounded-md bg-primary px-3 py-1.5 font-medium text-white disabled:opacity-50"
      >
        {t("laundry.collect")}
      </button>
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function BatchRow({
  batch,
  onStartAction,
  onChanged,
}: {
  batch: LinenBatch;
  onStartAction: () => void;
  onChanged: (notice: string) => void;
}) {
  const { t, locale } = useLocale();
  const next = NEXT_STATUS[batch.status];
  const [returned, setReturned] = useState<Partial<Record<LinenItemType, string>>>({});
  const [condemned, setCondemned] = useState<Partial<Record<LinenItemType, string>>>({});
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What was refused at one step says nothing about the next.
  useEffect(() => setError(null), [batch.status]);
  const [history, setHistory] = useState<BatchEvent[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Returned starts EMPTY: pre-filling it with the number sent let a click
  // record "nothing missing" without anyone counting (QA Dec 2026).
  const countsFor = batch.items.map((line) => ({
    item_type: line.item_type,
    returned: (returned[line.item_type] ?? "").trim() === "" ? NaN : count(returned[line.item_type] ?? ""),
    condemned: count(condemned[line.item_type] ?? ""),
  }));
  const label = (item: LinenItemType) => t(`laundry.item.${item}` as "laundry.item.other");
  const stage = (status: string) => t(`laundry.status.${status}` as "laundry.status.collected");
  const countProblem = (): string | null => {
    for (const [i, c] of countsFor.entries()) {
      const sent = batch.items[i].quantity;
      const raw = (returned[c.item_type] ?? "").trim();
      if (raw === "") return t("laundry.errCountBack", { item: label(c.item_type) });
      if (!Number.isInteger(c.returned)) return t("laundry.errWholeNumbers", { items: `${label(c.item_type)} (${t("laundry.returnedCount")})` });
      if (!Number.isInteger(c.condemned)) return t("laundry.errWholeNumbers", { items: `${label(c.item_type)} (${t("laundry.condemned")})` });
      if (c.returned + c.condemned > sent)
        return t("laundry.errMoreThanSent", { item: label(c.item_type), counted: c.returned + c.condemned, sent });
    }
    return null;
  };

  async function toggleHistory() {
    if (history !== null) {
      setHistory(null);
      return;
    }
    setHistoryLoading(true);
    try {
      setHistory(await getBatchHistory(batch.id));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("laundry.errLoad"));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function move() {
    if (!next || busy) return;
    onStartAction();
    if (next === "returned") {
      const problem = countProblem();
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      await advanceBatch(batch.id, next === "returned" ? { status: next, counts: countsFor } : { status: next }, key);
      setKey(newIdempotencyKey());
      if (history !== null) {
        setHistory(await getBatchHistory(batch.id));
      }
      const missing =
        next === "returned"
          ? countsFor.reduce((sum, c, i) => sum + (batch.items[i].quantity - c.returned - c.condemned), 0)
          : 0;
      onChanged(
        next !== "returned"
          ? t("laundry.movedNotice", { status: stage(next) })
          : missing > 0
            ? t("laundry.returnedMissingNotice", { count: missing })
            : t("laundry.returnedNotice"),
      );
    } catch (cause) {
      const code = cause instanceof ApiError ? apiErrorCode(cause.payload) : null;
      if (code === "wrong_step" || code === "batch_returned") {
        // Somebody else moved it since this list was loaded. The card said
        // "Washing" beside "a ready batch goes to returned next" (NYF-38).
        setKey(newIdempotencyKey());
        onChanged(t("laundry.alreadyMoved", { batch: where }));
        return;
      }
      setError(cause instanceof ApiError ? cause.message : t("laundry.errSave"));
    } finally {
      setBusy(false);
    }
  }

  const where = [batch.ward_name ?? batch.source, batch.bed_number ? t("kitchen.bed", { bed: batch.bed_number }) : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <li className={`rounded border p-3 text-sm ${batch.is_overdue ? "border-red-300" : "border-border"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">
            {where || "—"}
            {batch.is_infected ? (
              <span className="ml-2 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">
                {t("laundry.infectedBadge")}
              </span>
            ) : null}
            {batch.is_overdue ? (
              <span className="ml-2 rounded bg-red-100 px-1.5 py-0.5 text-xs font-semibold text-red-800">
                {t("laundry.overdueWithDuration", {
                  duration:
                    batch.hours_in_laundry != null
                      ? formatDurationHours(batch.hours_in_laundry, locale)
                      : ">48h",
                })}
              </span>
            ) : null}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("laundry.collectedAt", { when: formatDateTime(batch.collected_at, undefined, locale) })}
            {batch.returned_at
              ? ` · ${t("laundry.returnedAt", { when: formatDateTime(batch.returned_at, undefined, locale) })}`
              : ""}
          </p>
          {batch.vendor_name || batch.challan_number ? (
            <p className="text-xs text-muted-foreground">
              {[
                batch.vendor_name ? t("laundry.vendorIs", { name: batch.vendor_name }) : null,
                batch.challan_number ? t("laundry.challanIs", { number: batch.challan_number }) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
          {batch.notes ? <p className="mt-1 text-xs">{batch.notes}</p> : null}
          {next === "returned" ? null : (
            <p className="mt-1 text-xs">
              {batch.items.map((line, index) => (
                <span key={line.item_type} className={line.missing_quantity ? "text-red-700" : ""}>
                  {index > 0 ? " · " : ""}
                  <span className="font-medium">{label(line.item_type)}</span> {line.quantity}
                  {/* Only a difference is worth the space: all back needs no words. */}
                  {line.condemned_quantity ? ` (${t("laundry.condemned")} ${line.condemned_quantity})` : ""}
                  {line.missing_quantity ? ` (${t("laundry.summary.missing")} ${line.missing_quantity})` : ""}
                </span>
              ))}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={historyLoading}
            onClick={() => void toggleHistory()}
            className="text-xs underline disabled:opacity-50"
          >
            {history !== null ? t("laundry.hideTimeline") : t("laundry.timeline")}
          </button>
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${BADGE[batch.status]}`}>{stage(batch.status)}</span>
          {next ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void move()}
              className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              {t("laundry.moveTo", { status: stage(next) })}
            </button>
          ) : null}
        </div>
      </div>
      {next === "returned" ? (
        <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-xs">
          {batch.items.map((line) => (
            <li key={line.item_type} className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{label(line.item_type)}</span>
              <span className="text-muted-foreground">{t("laundry.lineSummary", { sent: line.quantity })}</span>
              <label className="flex items-center gap-1">
                {t("laundry.returnedCount")}
                <input
                  inputMode="numeric"
                  value={returned[line.item_type] ?? ""}
                  onChange={(e) => setReturned((r) => ({ ...r, [line.item_type]: e.target.value }))}
                  className="w-14 rounded-md border border-border px-1 py-0.5 text-right"
                />
              </label>
              <label className="flex items-center gap-1">
                {t("laundry.condemned")}
                <input
                  inputMode="numeric"
                  value={condemned[line.item_type] ?? ""}
                  onChange={(e) => setCondemned((c) => ({ ...c, [line.item_type]: e.target.value }))}
                  className="w-14 rounded-md border border-border px-1 py-0.5 text-right"
                />
              </label>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="mt-1 text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {history !== null ? (
        <ul className="mt-2 space-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
          {history.map((event, idx) => (
            <li key={`${event.changed_at}-${idx}`}>
              {formatDateTime(event.changed_at, undefined, locale)} ·{" "}
              {event.from_status ? `${stage(event.from_status)} → ${stage(event.to_status)}` : stage(event.to_status)} ·{" "}
              {event.changed_by}
              {event.notes ? ` · ${event.notes}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
