"use client";

/**
 * Purchase orders — the step upstream of receiving.
 *
 * Until now goods were received against no order at all: `grn.purchase_order_id`
 * existed, was always null, and nothing could set it. That means a GRN could
 * record any quantity of anything from any supplier with nothing to check it
 * against. Linking a receipt to an order is what makes over-delivery,
 * wrong-supplier and phantom-line receipts detectable rather than merely
 * unlikely.
 *
 * WHAT THIS SCREEN DELIBERATELY CANNOT DO
 *
 * Mark an order received. `received` and `partially_received` are set by the
 * SERVER when a GRN linked to the order is verified — they are not offered as
 * transitions, and the type does not include them. A clerk who could tick
 * "received" by hand would let the paperwork assert goods arrived that no
 * goods-receipt ever recorded, which is precisely the reconciliation the order
 * exists to provide.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { searchMedicines } from "@/features/pharmacy/api";
import { getMe } from "@/features/session/api";
import type { MedicineSearchResult } from "@/features/pharmacy/types";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { toast } from "@/components/ui/toast";
import { api, ApiError } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { formatQuantity, formatQuantityDiff } from "@/lib/format-quantity";
import { useLocale, type MessageKey } from "@/lib/i18n";

import {
  createPurchaseOrder,
  listPurchaseOrders,
  listSuppliers,
  transitionPurchaseOrder,
} from "./api";
import type { PurchaseOrder, PurchaseOrderStatus, Supplier } from "./types";

interface DraftLine {
  item_id: string;
  item_name: string;
  quantity: string;
  unit_price: string;
}

function statusTone(status: PurchaseOrderStatus): string {
  if (status === "received") return "bg-green-100 text-green-800";
  if (status === "cancelled") return "bg-red-100 text-red-800";
  if (status === "partially_received") return "bg-blue-100 text-blue-800";
  return "bg-amber-100 text-amber-900";
}

/** The server's limits: whole packs, and a price in rupees and paise. */
const WHOLE = /^[1-9]\d*$/;
const MAX_QUANTITY = 1_000_000;
const PRICE = /^\d{1,8}(\.\d{1,2})?$/;

/** Ordered minus received, per line. Both are decimal strings from the server. */
function outstanding(quantity: string, received: string): string {
  // Displayed only. Never sent back — the server owns this arithmetic, and two
  // implementations of it would eventually disagree about what is owed.
  return formatQuantityDiff(quantity, received);
}

export function PurchaseOrderWorkspace() {
  const { locale, t } = useLocale();
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [orders, setOrders] = useState<PurchaseOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<PurchaseOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [meId, setMeId] = useState<string | null>(null);

  useEffect(() => {
    getMe().then((me) => setMeId(me.id)).catch(() => setMeId(null));
  }, []);

  const [supplierId, setSupplierId] = useState("");
  const [newSupplier, setNewSupplier] = useState("");
  const [expectedDate, setExpectedDate] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<MedicineSearchResult[]>([]);

  const reload = useCallback(async () => {
    try {
      const [supplierList, orderList] = await Promise.all([
        listSuppliers(),
        listPurchaseOrders(),
      ]);
      setSuppliers(supplierList);
      setOrders(orderList);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("inventory.err.loadPurchaseOrders"));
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

  // What is still missing, in the order of the form. A line without a quantity
  // used to be left out of the order without a word (30 Dec 2026).
  const missing: MessageKey | null = useMemo(() => {
    if (!supplierId) return "inventory.po.needSupplier";
    if (expectedDate && expectedDate < localToday()) return "inventory.po.needFutureDate";
    if (lines.length === 0) return "inventory.po.needItem";
    if (lines.some((l) => !WHOLE.test(l.quantity.trim()) || Number(l.quantity) > MAX_QUANTITY)) {
      return "inventory.po.needQuantity";
    }
    if (lines.some((l) => l.unit_price.trim() && !PRICE.test(l.unit_price.trim()))) return "inventory.po.needPrice";
    return null;
  }, [supplierId, expectedDate, lines]);

  const addSupplier = async () => {
    setBusy(true);
    setFormError(null);
    try {
      const created = await api<Supplier>("/pharmacy/suppliers", {
        method: "POST", body: JSON.stringify({ name: newSupplier.trim() }), idempotencyKey: null,
      });
      setSuppliers((list) => list.some((s) => s.id === created.id) ? list : [...list, created]);
      setSupplierId(created.id);
      setNewSupplier("");
      toast.success(t("inventory.po.supplierAdded", { name: created.name }));
    } catch (reason) {
      setFormError(reason instanceof ApiError ? reason.message : t("inventory.po.supplierFailed"));
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (missing) return;
    setBusy(true);
    setFormError(null);
    try {
      const order = await createPurchaseOrder({
        supplier_id: supplierId,
        expected_date: expectedDate || null,
        items: lines.map((l) => ({
          item_id: l.item_id,
          quantity: l.quantity.trim(),
          unit_price: l.unit_price.trim() || null,
        })),
      });
      setSupplierId("");
      setExpectedDate("");
      setLines([]);
      toast.success(t("inventory.po.raised", { number: order.po_number }));
      await reload();
    } catch (reason) {
      setFormError(reason instanceof ApiError ? reason.message : t("inventory.err.raiseOrder"));
    } finally {
      setBusy(false);
    }
  };

  const move = async (id: string, target: "approved" | "sent" | "cancelled") => {
    setBusy(true);
    try {
      const order = await transitionPurchaseOrder(id, target);
      setCancelling(null);
      toast.success(t(`inventory.po.done.${target}`, { number: order.po_number }));
      await reload();
    } catch (reason) {
      // Next to the orders, not at the top of the tab, where nobody was looking.
      toast.error(reason instanceof ApiError ? reason.message : t("inventory.err.updateOrder"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      {error ? (
        <p role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      ) : null}

      <section className="rounded border border-gray-200 p-4">
        <h3 className="text-base font-semibold">{t("inventory.po.raiseTitle")}</h3>
        <p className="mt-1 text-sm text-gray-600">{t("inventory.po.raiseHint")}</p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.po.supplier")}</span>
            <select
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
            >
              <option value="">{t("common.selectEllipsis")}</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            {/* No supplier could be added anywhere (QA 10 Oct 2026). */}
            <span className="mt-2 flex gap-2">
              <input value={newSupplier} maxLength={200} onChange={(e) => setNewSupplier(e.target.value)}
                placeholder={t("inventory.ui.newSupplierName")} aria-label={t("inventory.ui.newSupplierName")} className="flex-1 rounded border border-gray-300 p-2" />
              <button type="button" disabled={busy || newSupplier.trim().length < 2}
                onClick={() => void addSupplier()}
                className="rounded border border-gray-300 px-3 text-sm disabled:opacity-50">{t("inventory.ui.addSupplier")}</button>
            </span>
          </label>
          <label className="text-sm">
            <span className="block text-gray-700">{t("inventory.po.expectedDelivery")}</span>
            <input
              type="date"
              min={localToday()}
              className="mt-1 w-full rounded border border-gray-300 p-2"
              value={expectedDate}
              onChange={(e) => setExpectedDate(e.target.value)}
            />
          </label>
        </div>

        <div className="mt-4">
          <input
            className="w-full rounded border border-gray-300 p-2 text-sm sm:max-w-sm"
            placeholder={t("inventory.po.searchItemsPlaceholder")}
            value={term}
            onFocus={() => setBrowsing(true)}
            onChange={(e) => setTerm(e.target.value)}
          />
          {searchError ? <p className="mt-1 text-xs text-danger">{searchError}</p> : null}
          {matches.length > 0 ? (
            <ul className="mt-1 max-h-40 max-w-sm overflow-auto rounded border border-gray-200 text-sm">
              {matches.map((m) => (
                <li key={m.item_id}>
                  <button
                    type="button"
                    className="w-full px-2 py-1 text-left hover:bg-gray-100"
                    onClick={() => {
                      setLines((cur) =>
                        cur.some((l) => l.item_id === m.item_id)
                          ? cur
                          : [
                              ...cur,
                              { item_id: m.item_id, item_name: m.name, quantity: "", unit_price: "" },
                            ],
                      );
                      setBrowsing(false);
                      setTerm("");
                      setMatches([]);
                    }}
                  >
                    {m.name}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {lines.length > 0 ? (
          <ul className="mt-4 space-y-2">
            {lines.map((line, index) => (
              <li key={line.item_id} className="flex flex-wrap items-center gap-3 text-sm">
                <span className="flex-1">{line.item_name}</span>
                <input
                  type="number" min="1" max={MAX_QUANTITY} step="1" placeholder={t("inventory.po.qtyPlaceholder")}
                  aria-label={t("inventory.po.qtyLabel", { name: line.item_name })}
                  className="w-24 rounded border border-gray-300 p-1"
                  value={line.quantity}
                  onChange={(e) =>
                    setLines((cur) =>
                      cur.map((l, i) => (i === index ? { ...l, quantity: e.target.value } : l)),
                    )
                  }
                />
                <input
                  type="number" min="0" step="0.01" placeholder={t("inventory.po.unitPricePlaceholder")}
                  aria-label={t("inventory.po.unitPriceLabel", { name: line.item_name })}
                  className="w-28 rounded border border-gray-300 p-1"
                  value={line.unit_price}
                  onChange={(e) =>
                    setLines((cur) =>
                      cur.map((l, i) => (i === index ? { ...l, unit_price: e.target.value } : l)),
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
              </li>
            ))}
          </ul>
        ) : null}

        {missing && (supplierId || lines.length > 0) ? (
          <p className="mt-4 text-xs text-gray-600">{t(missing)}</p>
        ) : null}
        {formError ? (
          <p role="alert" className="mt-4 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">{formError}</p>
        ) : null}
        <button
          type="button"
          disabled={busy || missing !== null}
          onClick={() => void submit()}
          className="mt-4 rounded bg-primary px-4 py-2 text-sm text-white disabled:bg-gray-300"
        >
          {t("inventory.po.raiseOrder")}
        </button>
      </section>

      <section>
        <h3 className="text-base font-semibold">{t("inventory.po.ordersTitle")}</h3>
        {orders === null ? (
          <p className="mt-2 text-sm text-gray-600">{t("common.loading")}</p>
        ) : orders.length === 0 ? (
          <p className="mt-2 text-sm text-gray-600">{t("inventory.po.empty")}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {orders.map((po) => (
              <li key={po.id} className="rounded border border-gray-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">{po.po_number}</span>
                    <span className="text-gray-600">
                      {" "}
                      · {po.supplier_name}
                      {po.expected_date
                        ? ` · ${t("inventory.expectedLabel", { date: formatDate(po.expected_date, locale) })}`
                        : ""}
                      {po.created_by_name ? ` · ${t("inventory.po.raisedBy", { name: po.created_by_name })}` : ""}
                    </span>
                  </div>
                  <span className={`rounded px-2 py-0.5 text-xs ${statusTone(po.status)}`}>
                    {t(`inventory.po.status.${po.status}`)}
                  </span>
                </div>

                <ul className="mt-2 text-gray-600">
                  {po.items.map((item) => (
                    <li key={item.id}>
                      {t("inventory.po.lineSummary", {
                        name: item.item_name,
                        ordered: formatQuantity(item.quantity),
                        received: formatQuantity(item.received_quantity),
                        outstanding: outstanding(item.quantity, item.received_quantity),
                      })}
                    </li>
                  ))}
                </ul>

                {po.status === "draft" || po.status === "approved" ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {po.status === "draft" ? (
                      // Maker-checker: the author never sees Approve on their own
                      // order; the server refuses it too.
                      po.created_by && po.created_by === meId ? (
                        <span className="self-center text-xs text-gray-600">
                          {t("inventory.po.otherMustApprove")}
                        </span>
                      ) : (
                        <button
                          type="button" disabled={busy}
                          onClick={() => void move(po.id, "approved")}
                          className="rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                        >
                          {t("common.approve")}
                        </button>
                      )
                    ) : (
                      <button
                        type="button" disabled={busy}
                        onClick={() => void move(po.id, "sent")}
                        className="rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                      >
                        {t("inventory.po.markSent")}
                      </button>
                    )}
                    <button
                      type="button" disabled={busy}
                      onClick={() => setCancelling(po)}
                      className="rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
                    >
                      {t("inventory.po.cancelOrder")}
                    </button>
                  </div>
                ) : null}

                {po.status === "partially_received" || po.status === "received" ? (
                  <p className="mt-2 text-xs text-gray-600">
                    {t("inventory.po.receivedByServerHint")}
                  </p>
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
        title={t("inventory.po.cancelTitle", { number: cancelling?.po_number ?? "" })}
        actions={
          <>
            <Button variant="outlined" disabled={busy} onClick={() => setCancelling(null)}>{t("inventory.po.keepOrder")}</Button>
            <Button
              variant="contained" color="error" disabled={busy}
              onClick={() => cancelling && void move(cancelling.id, "cancelled")}
            >
              {t("inventory.po.cancelOrder")}
            </Button>
          </>
        }
      >
        <p className="text-sm">{t("inventory.po.cancelBody")}</p>
      </Modal>
    </div>
  );
}
