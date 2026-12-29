"use client";

/**
 * Goods receipt: log a delivery, then verify it into stock.
 *
 * THE TWO STEPS ARE KEPT VISUALLY SEPARATE ON PURPOSE.
 *
 * Creating a GRN records that boxes arrived. It puts nothing into stock —
 * `inventory_batches` gains rows only when the GRN is VERIFIED, which writes
 * `purchase` rows to `stock_ledger` and lets the database trigger apply them.
 * A storekeeper who believes logging the delivery made it dispensable will tell
 * a pharmacist stock is available that the system will refuse to dispense.
 *
 * So an unverified GRN is labelled "not in stock yet" rather than shown as a
 * neutral row, and verification asks for the destination store, because that
 * choice decides which location the quantity becomes available from.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { toast } from "@/components/ui/toast";
import { searchMedicines } from "@/features/pharmacy/api";
import type { MedicineSearchResult } from "@/features/pharmacy/types";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { ApiError } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { formatQuantity } from "@/lib/format-quantity";
import { useLocale, type MessageKey } from "@/lib/i18n";

import {
  cancelGrn,
  createGrn,
  createStockLocation,
  listGrns,
  listPurchaseOrders,
  listStockLocations,
  listSuppliers,
  verifyGrn,
} from "./api";
import { STORE_TYPES, storeTypeLabel } from "./labels";
import type {
  GrnItemDraft,
  GrnListRow,
  PurchaseOrder,
  StockLocation,
  StockLocationType,
  Supplier,
} from "./types";

const EMPTY_LINE: GrnItemDraft = {
  item_id: "",
  item_name: "",
  batch_number: "",
  expiry_date: "",
  quantity: "",
  unit_price: "",
  issue_rate_mrp: "",
};

/** Suppliers deliver whole tablets, vials and packs. */
function isWhole(quantity: string): boolean {
  return /^[1-9]\d{0,6}$/.test(quantity.trim());
}

function statusTone(status: string): string {
  if (status === "verified") return "bg-green-100 text-green-800";
  // GRN's terminal negative state is 'cancelled'; there is no 'rejected'.
  if (status === "cancelled") return "bg-red-100 text-red-800";
  return "bg-amber-100 text-amber-900";
}

export function GrnWorkspace({ onStockChange }: { onStockChange?: () => void } = {}) {
  const { locale, t } = useLocale();
  const { user: currentUser } = useCurrentUser();
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrder[]>([]);
  const [rows, setRows] = useState<GrnListRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Kept apart from `error`: a refused receipt is explained beside its button,
  // not at the top of a page the user has scrolled past.
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [purchaseOrderId, setPurchaseOrderId] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [receivedDate, setReceivedDate] = useState(() => localToday());
  const [storeFor, setStoreFor] = useState<Record<string, string>>({});
  const [lines, setLines] = useState<GrnItemDraft[]>([{ ...EMPTY_LINE }]);

  const [newStore, setNewStore] = useState("");
  const [newStoreType, setNewStoreType] = useState<StockLocationType>("pharmacy");
  const [storeManagerOpen, setStoreManagerOpen] = useState(false);

  const [search, setSearch] = useState("");
  const [matches, setMatches] = useState<MedicineSearchResult[]>([]);
  const [activeLine, setActiveLine] = useState<number | null>(null);

  const reload = useCallback(async () => {
    try {
      const [supplierList, locationList, grnList, poList] = await Promise.all([
        listSuppliers(),
        listStockLocations(),
        listGrns(),
        listPurchaseOrders(),
      ]);
      setSuppliers(supplierList);
      setLocations(locationList);
      setRows(grnList);
      setPurchaseOrders(
        poList.filter((po) =>
          ["sent", "partially_received", "approved"].includes(po.status),
        ),
      );
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("inventory.err.loadGrn"));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const term = search.trim();
    // The focused line lists the catalogue; one character is too few to narrow.
    if (term.length === 1 || activeLine === null) {
      setMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      searchMedicines(term)
        .then((response) => {
          if (!cancelled) setMatches(response.items);
        })
        .catch(() => {
          if (!cancelled) setMatches([]);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, activeLine]);

  const updateLine = (index: number, patch: Partial<GrnItemDraft>) => {
    setLines((current) =>
      current.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    );
  };

  /**
   * Every line requires an item, a non-blank batch number, an expiry date, and
   * a positive quantity. Blank batches or missing expiry dates fail GRN
   * verification and break FEFO dispensing (Inventory Bug 1).
   */
  const incompleteLines = useMemo(
    () =>
      lines.filter(
        (line) =>
          (line.item_id || line.quantity || line.batch_number || line.expiry_date) &&
          !(
            line.item_id &&
            line.batch_number.trim().length > 0 &&
            Boolean(line.expiry_date) &&
            isWhole(line.quantity)
          ),
      ),
    [lines],
  );

  const readyLines = useMemo(
    () =>
      lines.filter(
        (line) =>
          line.item_id &&
          line.batch_number.trim().length > 0 &&
          Boolean(line.expiry_date) &&
          isWhole(line.quantity),
      ),
    [lines],
  );

  /** Names every required field the line still needs, quantity included. */
  const missingOn = (line: GrnItemDraft): string | null => {
    if (!incompleteLines.includes(line)) return null;
    const missing = [
      !line.item_id && t("inventory.col.item"),
      !line.batch_number.trim() && t("inventory.grn.batchNo"),
      !line.expiry_date && t("inventory.grn.expiry"),
      !isWhole(line.quantity) && t("inventory.grn.wholeQuantity"),
    ].filter(Boolean);
    return t("inventory.grn.lineNeeds", { fields: missing.join(", ") });
  };

  /** The batches that had expired before they arrived: they go back. */
  const expiredOnArrival = (line: GrnItemDraft) =>
    Boolean(line.expiry_date && receivedDate) && line.expiry_date < receivedDate;

  // Why the button is grey while the form is still empty. A line that has been
  // started names its own missing fields.
  const stillNeeded = !supplierId
    ? t("inventory.grn.chooseSupplier")
    : readyLines.length === 0 && incompleteLines.length === 0
      ? t("inventory.grn.addOneLine")
      : null;

  const canSubmit =
    !lines.some(expiredOnArrival) &&
    Boolean(supplierId) &&
    Boolean(receivedDate) &&
    receivedDate <= localToday() &&
    readyLines.length > 0 &&
    incompleteLines.length === 0 &&
    !busy;

  const linkableOrders = useMemo(() => {
    if (!supplierId) return purchaseOrders;
    return purchaseOrders.filter((po) => po.supplier_id === supplierId);
  }, [purchaseOrders, supplierId]);

  const selectPurchaseOrder = (poId: string) => {
    setPurchaseOrderId(poId);
    const po = purchaseOrders.find((entry) => entry.id === poId);
    if (po) setSupplierId(po.supplier_id);
  };

  const submit = async () => {
    setBusy(true);
    setSubmitError(null);
    try {
      await createGrn({
        supplier_id: supplierId,
        purchase_order_id: purchaseOrderId || null,
        invoice_number: invoiceNumber.trim() || null,
        received_date: receivedDate,
        items: readyLines.map((line) => ({
          item_id: line.item_id,
          batch_number: line.batch_number.trim(),
          expiry_date: line.expiry_date,
          quantity: line.quantity,
          unit_price: line.unit_price.trim() || null,
          issue_rate_mrp: line.issue_rate_mrp.trim() || null,
        })),
      });
      setPurchaseOrderId("");
      setSupplierId("");
      setInvoiceNumber("");
      setReceivedDate(localToday());
      setLines([{ ...EMPTY_LINE }]);
      toast.success(t("inventory.grn.recordedToast"));
      await reload();
    } catch (reason) {
      setSubmitError(reason instanceof ApiError ? reason.message : t("inventory.err.recordReceipt"));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (grnId: string, stockLocationId: string) => {
    setBusy(true);
    try {
      await verifyGrn(grnId, stockLocationId);
      toast.success(t("inventory.grn.verifiedToast"));
      onStockChange?.();
      await reload();
    } catch (reason) {
      toast.error(reason instanceof ApiError ? reason.message : t("inventory.err.verifyReceipt"));
    } finally {
      setBusy(false);
    }
  };

  const [cancelling, setCancelling] = useState<GrnListRow | null>(null);
  const handleCancelDraft = async (grnId: string) => {
    setBusy(true);
    try {
      await cancelGrn(grnId);
      setCancelling(null);
      toast.success(t("inventory.grn.cancelledToast"));
      await reload();
    } catch (reason) {
      toast.error(reason instanceof ApiError ? reason.message : t("inventory.err.cancelGrn"));
    } finally {
      setBusy(false);
    }
  };

  const handleAddStore = async () => {
    if (newStore.trim().length < 2) return;
    setBusy(true);
    try {
      await createStockLocation(newStore.trim(), newStoreType);
      setNewStore("");
      toast.success(t("inventory.store.addedToast"));
      await reload();
    } catch (reason) {
      toast.error(reason instanceof ApiError ? reason.message : t("inventory.err.addStore"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      {error ? (
        <p
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800"
        >
          {error}
        </p>
      ) : null}

      <section className="rounded border border-gray-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold">{t("inventory.store.managerTitle")}</h3>
            <p className="text-xs text-gray-600">
              {t("inventory.store.countSummary", { count: locations.length })}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setStoreManagerOpen((open) => !open)}
            className="rounded border border-gray-300 px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            {storeManagerOpen ? t("common.close") : t("inventory.store.addStoreButton")}
          </button>
        </div>
        {(storeManagerOpen || locations.length === 0) ? (
          <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-gray-100 pt-3 text-sm">
            <label className="text-xs">
              <span className="block text-gray-700">{t("inventory.store.nameLabel")}</span>
              <input
                value={newStore}
                onChange={(e) => setNewStore(e.target.value)}
                maxLength={120}
                placeholder={t("inventory.store.namePlaceholder")}
                className="mt-1 rounded border border-gray-300 p-1.5 text-sm"
              />
            </label>
            <label className="text-xs">
              <span className="block text-gray-700">{t("inventory.store.typeLabel")}</span>
              <select
                value={newStoreType}
                onChange={(e) =>
                  setNewStoreType(e.target.value as StockLocationType)
                }
                className="mt-1 rounded border border-gray-300 p-1.5 text-sm"
              >
                {STORE_TYPES.map((lt) => (
                  <option key={lt} value={lt}>
                    {storeTypeLabel(lt, t)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={busy || newStore.trim().length < 2}
              onClick={() => void handleAddStore()}
              className="rounded bg-primary px-3 py-1.5 text-xs text-white disabled:bg-gray-300"
            >
              {t("inventory.store.addStoreButton")}
            </button>
          </div>
        ) : null}
        {locations.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {locations.map((loc) => (
              <span
                key={loc.id}
                className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs text-gray-700"
              >
                {loc.name}{loc.location_type ? ` (${storeTypeLabel(loc.location_type, t)})` : ""}
              </span>
            ))}
          </div>
        ) : null}
      </section>

      <section className="rounded border border-gray-200 p-4">
        <h3 className="text-base font-semibold">{t("inventory.grn.recordTitle")}</h3>
        <p className="mt-1 text-sm text-gray-600">{t("inventory.grn.recordHint")}</p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="text-sm sm:col-span-2">
            <span className="block text-gray-700">{t("inventory.grn.linkPo")}</span>
            <select
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={purchaseOrderId}
              onChange={(event) => selectPurchaseOrder(event.target.value)}
            >
              <option value="">{t("inventory.grn.noPo")}</option>
              {linkableOrders.map((po) => (
                <option key={po.id} value={po.id}>
                  {po.po_number} · {po.supplier_name} · {t(`inventory.po.status.${po.status}`)}
                </option>
              ))}
            </select>
            {purchaseOrderId ? (
              <p className="mt-1 text-xs text-gray-600">{t("inventory.grn.linkPoHint")}</p>
            ) : null}
          </label>
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.po.supplier")}</span>
            <select
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={supplierId}
              onChange={(event) => {
                setSupplierId(event.target.value);
                if (purchaseOrderId) {
                  const linked = purchaseOrders.find((po) => po.id === purchaseOrderId);
                  if (linked && linked.supplier_id !== event.target.value) {
                    setPurchaseOrderId("");
                  }
                }
              }}
            >
              <option value="">{t("common.selectEllipsis")}</option>
              {suppliers.map((supplier) => (
                <option key={supplier.id} value={supplier.id}>
                  {supplier.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.grn.invoiceNo")}</span>
            <input
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={invoiceNumber}
              onChange={(event) => setInvoiceNumber(event.target.value)}
            />
          </label>
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.grn.receivedOn")}</span>
            <input
              type="date"
              max={localToday()}
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={receivedDate}
              onChange={(event) => setReceivedDate(event.target.value)}
              aria-invalid={receivedDate > localToday()}
            />
            {receivedDate > localToday() ? (
              <span role="alert" className="text-xs text-danger">{t("inventory.grn.receivedInFuture")}</span>
            ) : null}
          </label>
        </div>

        <div className="mt-5 space-y-3">
          {lines.map((line, index) => (
            <div key={index} className="rounded border border-gray-200 p-3">
              <div className="grid gap-2 sm:grid-cols-5">
                <div className="sm:col-span-2">
                  <span className="block text-sm text-gray-700">{t("inventory.col.item")}</span>
                  {line.item_id ? (
                    <div className="mt-1 flex items-center justify-between rounded bg-gray-50 p-2 text-sm">
                      <span>{line.item_name}</span>
                      <button
                        type="button"
                        className="text-xs text-primary underline"
                        onClick={() => updateLine(index, { item_id: "", item_name: "" })}
                      >
                        {t("common.change")}
                      </button>
                    </div>
                  ) : (
                    <input
                      className="mt-1 w-full rounded border border-gray-300 p-2"
                      placeholder={t("inventory.grn.searchMedicinesPlaceholder")}
                      value={activeLine === index ? search : ""}
                      onFocus={() => {
                        setActiveLine(index);
                        setSearch("");
                      }}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                  )}
                  {activeLine === index && !line.item_id && matches.length > 0 ? (
                    <ul className="mt-1 max-h-40 overflow-auto rounded border border-gray-200 text-sm">
                      {matches.map((match) => (
                        <li key={match.item_id}>
                          <button
                            type="button"
                            className="w-full px-2 py-1 text-left hover:bg-gray-100"
                            onClick={() => {
                              updateLine(index, { item_id: match.item_id, item_name: match.name });
                              setSearch("");
                              setMatches([]);
                              setActiveLine(null);
                            }}
                          >
                            {match.name}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <label className="text-sm">
                  <span className="block text-gray-700">{t("inventory.grn.batchNo")} *</span>
                  <input
                    required
                    className="mt-1 w-full rounded border border-gray-300 p-2"
                    value={line.batch_number}
                    onChange={(event) => updateLine(index, { batch_number: event.target.value })}
                  />
                </label>
                <label className="text-sm">
                  <span className="block text-gray-700">{t("inventory.grn.expiry")} *</span>
                  <input
                    type="date"
                    required
                    className="mt-1 w-full rounded border border-gray-300 p-2"
                    value={line.expiry_date}
                    aria-invalid={expiredOnArrival(line)}
                    onChange={(event) => updateLine(index, { expiry_date: event.target.value })}
                  />
                  {expiredOnArrival(line) ? (
                    <span role="alert" className="text-xs text-danger">{t("inventory.grn.expiredOnArrival")}</span>
                  ) : null}
                </label>
                <label className="text-sm">
                  <span className="block text-gray-700">{t("inventory.field.quantity")} *</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    className="mt-1 w-full rounded border border-gray-300 p-2"
                    value={line.quantity}
                    onChange={(event) => updateLine(index, { quantity: event.target.value })}
                  />
                </label>
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-4">
                <label className="text-xs">
                  <span className="block text-gray-600">{t("inventory.grn.unitPrice")}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="mt-1 w-full rounded border border-gray-300 p-1.5 text-sm"
                    value={line.unit_price}
                    onChange={(event) => updateLine(index, { unit_price: event.target.value })}
                  />
                </label>
                <label className="text-xs">
                  <span className="block text-gray-600">{t("inventory.grn.issueRateMrp")}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="mt-1 w-full rounded border border-gray-300 p-1.5 text-sm"
                    value={line.issue_rate_mrp}
                    onChange={(event) => updateLine(index, { issue_rate_mrp: event.target.value })}
                  />
                </label>
                {lines.length > 1 ? (
                  <div className="flex items-end">
                    <button
                      type="button"
                      className="text-xs text-red-700 underline"
                      onClick={() =>
                        setLines((current) => current.filter((_, i) => i !== index))
                      }
                    >
                      {t("common.remove")}
                    </button>
                  </div>
                ) : null}
              </div>
              {missingOn(line) ? <p className="mt-2 text-xs text-amber-800">{missingOn(line)}</p> : null}
            </div>
          ))}
          <button
            type="button"
            className="text-sm text-primary underline"
            onClick={() => setLines((current) => [...current, { ...EMPTY_LINE }])}
          >
            {t("inventory.grn.addLine")}
          </button>
        </div>

        {submitError ? (
          <p role="alert" className="mt-4 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
            {submitError}
          </p>
        ) : null}
        {stillNeeded ? <p className="mt-4 text-xs text-gray-600">{stillNeeded}</p> : null}
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit()}
          className="mt-3 rounded bg-primary px-4 py-2 text-sm text-white disabled:bg-gray-300"
        >
          {t("inventory.grn.recordReceipt")}
        </button>
      </section>

      <section>
        <h3 className="text-base font-semibold">{t("inventory.grn.recentTitle")}</h3>
        {rows === null ? (
          <p className="mt-2 text-sm text-gray-600">{t("common.loading")}</p>
        ) : rows.length === 0 ? (
          <p className="mt-2 text-sm text-gray-600">{t("inventory.grn.empty")}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {rows.map((row) => (
              <li key={row.id} className="rounded border border-gray-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">{row.supplier_name}</span>
                    {row.invoice_number ? (
                      <span className="text-gray-600">
                        {" "}
                        · {t("inventory.grn.invoiceLabel", { number: row.invoice_number })}
                      </span>
                    ) : null}
                    <span className="text-gray-600">
                      {" "}
                      · {formatDate(row.received_date, locale)} ·{" "}
                      {row.line_count === 1
                        ? t("inventory.grn.lines", { count: row.line_count })
                        : t("inventory.grn.linesPlural", { count: row.line_count })}
                      {row.created_by_name
                        ? ` · ${t("inventory.grn.recordedBy", { name: row.created_by_name })}`
                        : ""}
                    </span>
                  </div>
                  <span className={`rounded px-2 py-0.5 text-xs ${statusTone(row.status)}`}>
                    {t(`inventory.grn.status.${row.status}` as MessageKey)}
                  </span>
                </div>

                {row.items.length > 0 ? (
                  <ul className="mt-1.5 space-y-0.5 text-xs text-gray-700">
                    {row.items.map((line, index) => (
                      <li key={index}>
                        {t("inventory.grn.lineDetail", {
                          item: line.item_name,
                          quantity: formatQuantity(line.quantity),
                          batch: line.batch_number ?? "—",
                          expiry: line.expiry_date ? formatDate(line.expiry_date, locale) : "—",
                        })}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {row.status === "draft" || row.status === "received" ? (
                  <div className="mt-3 border-t border-gray-100 pt-3">
                    <p className="text-xs text-amber-900">{t("inventory.grn.notInStockYet")}</p>
                    {locations.length === 0 ? (
                      <p className="mt-2 text-xs text-amber-900">
                        {t("inventory.store.addStoreFirstHint")}
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {row.created_by && currentUser?.id && row.created_by === currentUser.id ? (
                        <span className="text-xs text-gray-600">
                          {t("inventory.grn.selfVerifyBlocked")}
                        </span>
                      ) : (
                        <>
                          {/* Choosing a store used to post the stock at once. */}
                          <select
                            aria-label={t("inventory.grn.verifyIntoStore")}
                            className="rounded border border-gray-300 p-1 text-sm"
                            value={storeFor[row.id] ?? ""}
                            onChange={(event) => setStoreFor((current) => ({ ...current, [row.id]: event.target.value }))}
                            disabled={busy || locations.length === 0}
                          >
                            <option value="">{t("inventory.grn.verifyIntoStore")}</option>
                            {locations.map((location) => (
                              <option key={location.id} value={location.id}>
                                {location.name}{location.location_type ? ` (${storeTypeLabel(location.location_type, t)})` : ""}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={busy || !storeFor[row.id]}
                            onClick={() => void verify(row.id, storeFor[row.id])}
                            className="rounded bg-primary px-2.5 py-1 text-xs text-white disabled:bg-gray-300"
                          >
                            {t("inventory.grn.addToStock")}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setCancelling(row)}
                        className="rounded border border-red-300 px-2.5 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"
                      >
                        {t("inventory.grn.cancelDraft")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <Modal
        open={cancelling !== null}
        onClose={() => setCancelling(null)}
        disableClose={busy}
        title={t("inventory.grn.cancelTitle")}
        actions={
          <>
            <Button variant="outlined" disabled={busy} onClick={() => setCancelling(null)}>{t("inventory.grn.keepDraft")}</Button>
            <Button
              variant="contained" color="error" disabled={busy}
              onClick={() => cancelling && void handleCancelDraft(cancelling.id)}
            >
              {t("inventory.grn.cancelDraft")}
            </Button>
          </>
        }
      >
        <p className="text-sm">
          {t("inventory.grn.cancelBody", {
            supplier: cancelling?.supplier_name ?? "",
            invoice: cancelling?.invoice_number ?? "-",
          })}
        </p>
      </Modal>
    </div>
  );
}
