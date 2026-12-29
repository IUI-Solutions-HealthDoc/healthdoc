"use client";

/**
 * Moving stock between locations within one facility.
 *
 * DISPATCH AND RECEIVE ARE TWO STEPS, NOT ONE.
 *
 * Between them the goods belong to neither location: they have left the store
 * and not yet arrived on the ward. Collapsing that into a single button would
 * make a consignment that never turns up invisible — the source would show it
 * gone, the destination would show it present, and nothing would show it
 * missing. The gap between the two clicks is the only place a loss is
 * detectable.
 *
 * A transfer moves a SPECIFIC BATCH, not a quantity of an item. Expiry travels
 * with the goods, so the ward needs to know which batch it received, and FEFO
 * at the destination depends on it.
 */
import { useCallback, useEffect, useState } from "react";

import { toast } from "@/components/ui/toast";
import { searchMedicines } from "@/features/pharmacy/api";
import type { BatchAvailability, MedicineSearchResult } from "@/features/pharmacy/types";
import { ApiError } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/format-quantity";
import { useLocale } from "@/lib/i18n";

import {
  cancelStockTransfer,
  createStockLocation,
  createStockTransfer,
  dispatchStockTransfer,
  listStockLocations,
  listStockTransfers,
  receiveStockTransfer,
} from "./api";
import { STORE_TYPES, storeTypeLabel } from "./labels";
import type { StockLocation, StockLocationType, StockTransfer, StockTransferStatus } from "./types";

interface DraftLine {
  item_id: string;
  item_name: string;
  batch_id: string;
  batch_number: string;
  available: string;
  quantity: string;
}

function statusTone(status: StockTransferStatus): string {
  if (status === "received") return "bg-green-100 text-green-800";
  if (status === "cancelled") return "bg-red-100 text-red-800";
  if (status === "in_transit") return "bg-amber-100 text-amber-900";
  return "bg-gray-100 text-gray-700";
}

export function StockTransferWorkspace({ onStockChange }: { onStockChange?: () => void } = {}) {
  const { locale, t } = useLocale();
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [transfers, setTransfers] = useState<StockTransfer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<MedicineSearchResult[]>([]);
  const [picking, setPicking] = useState<MedicineSearchResult | null>(null);
  const [addingStore, setAddingStore] = useState(false);
  const [newStoreName, setNewStoreName] = useState("");
  const [newStoreType, setNewStoreType] = useState<StockLocationType>("ward");

  const reload = useCallback(async () => {
    try {
      const [locationList, transferList] = await Promise.all([
        listStockLocations(),
        listStockTransfers(),
      ]);
      setLocations(locationList);
      setTransfers(transferList);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("inventory.err.loadTransfers"));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Focusing the box lists the catalogue; typing narrows it. A failed search
  // said nothing and looked like an empty catalogue (QA 17 Oct 2026).
  const [browsing, setBrowsing] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  useEffect(() => {
    const q = term.trim();
    if (q.length === 1 || (q.length === 0 && !browsing)) {
      setMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      searchMedicines(q)
        .then((r) => {
          if (cancelled) return;
          setMatches(r.items);
          setSearchError(r.items.length ? null : t("inventory.noItemsMatch"));
        })
        .catch((reason) => {
          if (cancelled) return;
          setMatches([]);
          setSearchError(reason instanceof ApiError ? reason.message : t("inventory.errItemSearch"));
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [term, browsing, t]);

  const addBatch = (item: MedicineSearchResult, batch: BatchAvailability) => {
    setLines((cur) =>
      cur.some((l) => l.batch_id === batch.batch_id)
        ? cur
        : [
            ...cur,
            {
              item_id: item.item_id,
              item_name: item.name,
              batch_id: batch.batch_id,
              batch_number: batch.batch_number,
              available: batch.quantity,
              quantity: "",
            },
          ],
    );
    setPicking(null);
    setBrowsing(false);
    setTerm("");
    setMatches([]);
  };

  // A line asking for more than the batch holds will be refused by the
  // quantity >= 0 CHECK once the ledger is written. Caught here so the
  // storekeeper sees it while filling the form, not after submitting.
  const overdrawn = lines.filter(
    (l) => l.quantity !== "" && Number(l.quantity) > Number(l.available),
  );
  const ready = lines.filter((l) => Number(l.quantity) > 0);
  // Every batch on the list needs a quantity: one left empty used to be left
  // out of the transfer without a word.
  const missing = !fromId || !toId
    ? t("inventory.transfer.missingStores")
    : lines.length === 0
      ? t("inventory.transfer.missingLines")
      : ready.length < lines.length
        ? t("inventory.transfer.missingQuantity")
        : null;
  const canSubmit = !missing && overdrawn.length === 0 && !busy;

  const submit = async () => {
    setBusy(true);
    try {
      await createStockTransfer({
        from_location_id: fromId,
        to_location_id: toId,
        items: ready.map((l) => ({
          item_id: l.item_id,
          batch_id: l.batch_id,
          quantity: l.quantity,
        })),
      });
      setFromId("");
      setToId("");
      setLines([]);
      toast.success(t("inventory.transfer.createdToast"));
      await reload();
    } catch (reason) {
      toast.error(reason instanceof ApiError ? reason.message : t("inventory.err.createTransfer"));
    } finally {
      setBusy(false);
    }
  };

  const act = async (fn: () => Promise<unknown>, failure: string, success?: string) => {
    setBusy(true);
    try {
      await fn();
      if (success) toast.success(success);
      await reload();
    } catch (reason) {
      toast.error(reason instanceof ApiError ? reason.message : failure);
    } finally {
      setBusy(false);
    }
  };

  const handleAddStore = async () => {
    if (newStoreName.trim().length < 2) return;
    setBusy(true);
    try {
      await createStockLocation(newStoreName.trim(), newStoreType);
      setNewStoreName("");
      setAddingStore(false);
      toast.success(t("inventory.store.addedToast"));
      await reload();
    } catch (reason) {
      toast.error(reason instanceof ApiError ? reason.message : t("inventory.err.addStore"));
    } finally {
      setBusy(false);
    }
  };

  const pickingBatches = picking
    ? picking.batches.filter((b) => !fromId || b.stock_location_id === fromId)
    : [];

  return (
    <div className="space-y-8">
      {error ? (
        <p role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      ) : null}

      <section className="rounded border border-gray-200 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold">{t("inventory.transfer.moveTitle")}</h3>
            <p className="mt-1 text-sm text-gray-600">{t("inventory.transfer.moveHint")}</p>
          </div>
          <button
            type="button"
            onClick={() => setAddingStore((open) => !open)}
            className="rounded border border-gray-300 px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            {addingStore ? t("common.close") : t("inventory.store.addStoreButton")}
          </button>
        </div>

        {(addingStore || locations.length < 2) ? (
          <div className="mt-3 rounded border border-amber-200 bg-amber-50 p-3 text-xs">
            {locations.length < 2 ? (
              <p className="mb-2 text-amber-900">{t("inventory.transfer.needTwoStoresHint")}</p>
            ) : null}
            <div className="flex flex-wrap items-end gap-2">
              <label>
                <span className="block text-gray-700">{t("inventory.store.nameLabel")}</span>
                <input
                  value={newStoreName}
                  onChange={(e) => setNewStoreName(e.target.value)}
                  maxLength={120}
                  placeholder={t("inventory.store.namePlaceholder")}
                  className="mt-1 rounded border border-gray-300 bg-white p-1.5 text-sm"
                />
              </label>
              <label>
                <span className="block text-gray-700">{t("inventory.store.typeLabel")}</span>
                <select
                  value={newStoreType}
                  onChange={(e) =>
                    setNewStoreType(e.target.value as StockLocationType)
                  }
                  className="mt-1 rounded border border-gray-300 bg-white p-1.5 text-sm"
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
                disabled={busy || newStoreName.trim().length < 2}
                onClick={() => void handleAddStore()}
                className="rounded bg-primary px-3 py-1.5 text-xs text-white disabled:bg-gray-300"
              >
                {t("inventory.store.addStoreButton")}
              </button>
            </div>
          </div>
        ) : null}

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.transfer.from")}</span>
            <select
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={fromId}
              onChange={(e) => {
                const nextFrom = e.target.value;
                setFromId(nextFrom);
                if (nextFrom === toId) setToId("");
                setLines([]);
                setPicking(null);
              }}
            >
              <option value="">{t("common.selectEllipsis")}</option>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}{l.location_type ? ` (${storeTypeLabel(l.location_type, t)})` : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.transfer.to")}</span>
            <select
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={toId}
              onChange={(e) => setToId(e.target.value)}
            >
              <option value="">{t("common.selectEllipsis")}</option>
              {locations
                // A transfer to the same location is a no-op that would still
                // write two ledger rows. Excluded rather than validated after.
                .filter((l) => l.id !== fromId)
                .map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}{l.location_type ? ` (${storeTypeLabel(l.location_type, t)})` : ""}
                  </option>
                ))}
            </select>
          </label>
        </div>

        <div className="mt-4">
          <input
            className="w-full rounded border border-gray-300 p-2 text-sm sm:max-w-sm"
            placeholder={t("inventory.transfer.searchPlaceholder")}
            aria-label={t("inventory.transfer.searchPlaceholder")}
            value={term}
            onFocus={() => setBrowsing(true)}
            onChange={(e) => setTerm(e.target.value)}
          />
          {searchError ? <p className="mt-1 text-xs text-danger">{searchError}</p> : null}
          {matches.length > 0 && !picking ? (
            <ul className="mt-1 max-h-40 max-w-sm overflow-auto rounded border border-gray-200 text-sm">
              {matches.map((m) => (
                <li key={m.item_id}>
                  <button
                    type="button"
                    className="w-full px-2 py-1 text-left hover:bg-gray-100"
                    onClick={() => {
                      setPicking(m);
                      setBrowsing(false);
                    }}
                  >
                    {m.name}
                    <span className="text-gray-500">
                      {" "}
                      ·{" "}
                      {m.batches.length === 1
                        ? t("inventory.transfer.batchCount", { count: m.batches.length })
                        : t("inventory.transfer.batchCountPlural", { count: m.batches.length })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          {picking ? (
            <div className="mt-2 max-w-sm rounded border border-gray-200 p-2 text-sm">
              <p className="font-medium">
                {t("inventory.transfer.chooseBatch", { name: picking.name })}
              </p>
              {pickingBatches.length === 0 ? (
                <p className="mt-1 text-amber-800">{t("inventory.transfer.noBatches")}</p>
              ) : (
                <ul className="mt-1">
                  {pickingBatches.map((b) => (
                    <li key={b.batch_id}>
                      <button
                        type="button"
                        className="w-full px-1 py-1 text-left hover:bg-gray-100"
                        onClick={() => addBatch(picking, b)}
                      >{t("inventory.ui.batchNumberExpiresExpiryDateQuantity", { batch_number: b.batch_number, expiry_date: formatDate(b.expiry_date, locale), quantity: formatQuantity(b.quantity) })}</button>
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                className="mt-1 text-xs text-primary underline"
                onClick={() => setPicking(null)}
              >
                {t("common.cancel")}
              </button>
            </div>
          ) : null}
        </div>

        {lines.length > 0 ? (
          <ul className="mt-4 space-y-2">
            {lines.map((line, index) => {
              const over = line.quantity !== "" && Number(line.quantity) > Number(line.available);
              return (
                <li key={line.batch_id} className="text-sm">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="flex-1">
                      {line.item_name}{" "}
                      <span className="text-gray-600">{t("inventory.ui.batchBatchNumber", { batch_number: line.batch_number })}</span>
                    </span>
                    <input
                      type="number" min="0" step="0.01" placeholder={t("inventory.po.qtyPlaceholder")}
                      aria-label={t("inventory.po.qtyLabel", { name: line.item_name })}
                      className={`w-24 rounded border p-1 ${
                        over ? "border-red-400" : "border-gray-300"
                      }`}
                      value={line.quantity}
                      onChange={(e) =>
                        setLines((cur) =>
                          cur.map((l, i) => (i === index ? { ...l, quantity: e.target.value } : l)),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="text-xs text-primary underline"
                      onClick={() => setLines((cur) => cur.filter((_, i) => i !== index))}
                    >
                      {t("common.remove")}
                    </button>
                  </div>
                  {over ? (
                    <p className="mt-1 text-xs text-red-700">
                      {t("inventory.transfer.overdrawn", { available: formatQuantity(line.available) })}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}

        {missing ? <p className="mt-4 text-xs text-gray-600">{missing}</p> : null}
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit()}
          className="mt-3 rounded bg-primary px-4 py-2 text-sm text-white disabled:bg-gray-300"
        >
          {t("inventory.transfer.create")}
        </button>
      </section>

      <section>
        <h3 className="text-base font-semibold">{t("inventory.transfer.listTitle")}</h3>
        {transfers === null ? (
          <p className="mt-2 text-sm text-gray-600">{t("common.loading")}</p>
        ) : transfers.length === 0 ? (
          <p className="mt-2 text-sm text-gray-600">{t("inventory.transfer.empty")}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {transfers.map((transfer) => (
              <li key={transfer.id} className="rounded border border-gray-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="font-medium">{transfer.from_location_name}</span>
                    {" → "}
                    <span className="font-medium">{transfer.to_location_name}</span>
                    <span className="text-gray-600">
                      {" "}
                      ·{" "}
                      {transfer.items.length === 1
                        ? t("inventory.indent.lineCount", { count: transfer.items.length })
                        : t("inventory.indent.lineCountPlural", { count: transfer.items.length })}
                    </span>
                  </span>
                  <span className={`rounded px-2 py-0.5 text-xs ${statusTone(transfer.status)}`}>
                    {t(`inventory.transfer.status.${transfer.status}`)}
                  </span>
                </div>

                <ul className="mt-1 text-gray-600">
                  {transfer.items.map((item) => (
                    <li key={item.id}>{t("inventory.ui.itemNameBatchBatchNumberQuantity", { item_name: item.item_name, batch_number: item.batch_number, quantity: formatQuantity(item.quantity) })}</li>
                  ))}
                </ul>

                {transfer.status === "in_transit" ? (
                  <p className="mt-2 text-xs text-amber-900">{t("inventory.transfer.inTransit")}</p>
                ) : null}

                <div className="mt-2 flex flex-wrap gap-2">
                  {transfer.status === "requested" ? (
                    <>
                      <button
                        type="button" disabled={busy}
                        onClick={() =>
                          void act(
                            () => dispatchStockTransfer(transfer.id).then(() => onStockChange?.()),
                            t("inventory.err.dispatch"),
                            t("inventory.transfer.dispatchedToast"),
                          )
                        }
                        className="rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                      >
                        {t("inventory.transfer.dispatch")}
                      </button>
                      <button
                        type="button" disabled={busy}
                        onClick={() =>
                          void act(
                            () => cancelStockTransfer(transfer.id),
                            t("inventory.err.cancelTransfer"),
                            t("inventory.transfer.cancelledToast"),
                          )
                        }
                        className="rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
                      >
                        {t("common.cancel")}
                      </button>
                    </>
                  ) : null}
                  {transfer.status === "in_transit" ? (
                    <button
                      type="button" disabled={busy}
                      onClick={() =>
                        void act(
                          () => receiveStockTransfer(transfer.id).then(() => onStockChange?.()),
                          t("inventory.err.receive"),
                          t("inventory.transfer.receivedToast"),
                        )
                      }
                      className="rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                    >
                      {t("inventory.transfer.confirmReceipt")}
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
