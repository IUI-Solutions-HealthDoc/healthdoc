"use client";

import { usePageTitle } from "@/lib/use-page-title";
import { useCallback, useEffect, useRef, useState } from "react";

import { ModuleCapabilityGate } from "@/components/common/ModuleCapabilityGate";
import { ExpiryTracker } from "@/features/pharmacy/ExpiryTracker";
import { AdjustmentWorkspace } from "@/features/inventory/AdjustmentWorkspace";
import { GrnWorkspace } from "@/features/inventory/GrnWorkspace";
import { PurchaseOrderWorkspace } from "@/features/inventory/PurchaseOrderWorkspace";
import { StockTransferWorkspace } from "@/features/inventory/StockTransferWorkspace";
import { IndentWorkspace, type DraftLine } from "@/features/inventory/IndentWorkspace";
import { listReorderAlerts } from "@/features/pharmacy/api";
import type { ReorderAlertItem } from "@/features/pharmacy/types";
import { ApiError } from "@/lib/api";
import { formatQuantity, formatQuantityDiff } from "@/lib/format-quantity";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";

type StockTab = "purchase-orders" | "grn" | "transfers" | "indents" | "adjustments";

// Ordered as the goods move: ordered -> received -> moved between stores ->
// requested by a ward -> corrected. A storekeeper reading left to right is
// following the same path the stock takes.
/** Quantities are decimal strings; compute positive shortfall cleanly across whole or ".00" decimals. */
function shortfall(reorderLevel: string, current: string): string {
  const r = Number(reorderLevel);
  const c = Number(current);
  if (Number.isFinite(r) && Number.isFinite(c) && r > c) {
    return formatQuantityDiff(reorderLevel, current);
  }
  return formatQuantity(reorderLevel);
}

const STOCK_TABS: Array<{ id: StockTab; labelKey: MessageKey }> = [
  { id: "purchase-orders", labelKey: "inventory.tab.purchaseOrders" },
  { id: "grn", labelKey: "inventory.tab.grn" },
  { id: "transfers", labelKey: "inventory.tab.transfers" },
  { id: "indents", labelKey: "inventory.tab.indents" },
  { id: "adjustments", labelKey: "inventory.tab.adjustments" },
];

function Inventory() {
  const { t } = useLocale();
  const { user, isLoading: authLoading } = useAuth();
  // The store's own work is the pharmacist's and the admin's. Everyone else
  // who comes here asks the store for something, or decides such a request.
  const runsStore = Boolean(user?.roles?.some((role) => role === "pharmacist" || role === "admin"));
  const isHod = Boolean(user?.roles?.includes("hod"));
  usePageTitle(t(runsStore ? "inventory.title" : "inventory.indentsTitle"));
  const [tab, setTab] = useState<StockTab>("purchase-orders");
  const [indentPrefill, setIndentPrefill] = useState<DraftLine[] | undefined>(undefined);
  const stockMovement = useRef<HTMLElement>(null);
  const [alerts, setAlerts] = useState<ReorderAlertItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Raised whenever a tab below adds, moves or removes stock, so the figures
  // above it never show yesterday's shelf.
  const [stockVersion, setStockVersion] = useState(0);
  const stockChanged = useCallback(() => setStockVersion((version) => version + 1), []);

  const load = useCallback(async () => {
    // Reorder, expiry, purchasing and receiving reads are pharmacist/admin-only
    // and must never be mounted for a department.
    if (authLoading || !runsStore) return;
    try {
      const response = await listReorderAlerts();
      setAlerts(response.items);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("inventory.msg.couldNotLoadInventoryAlerts"));
    }
  }, [authLoading, runsStore]);

  useEffect(() => {
    void load();
  }, [load, stockVersion]);

  if (authLoading) {
    return <p className="p-6 text-sm text-muted-foreground">{t("common.loading")}</p>;
  }

  if (!runsStore) {
    return (
      <div className="space-y-6 p-6">
        <div>
          <h1 className="text-3xl font-semibold">{t("inventory.indentsTitle")}</h1>
          <p className="mt-2 max-w-prose text-sm text-muted-foreground">
            {t(isHod ? "inventory.hodSubtitle" : "inventory.staffIndentsSubtitle")}
          </p>
        </div>
        <IndentWorkspace />
      </div>
    );
  }

  return (
    <div className="space-y-8 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold">{t("inventory.title")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t("inventory.subtitle")}</p>
        </div>
        <button type="button" className="text-sm underline" onClick={stockChanged}>
          {t("common.refresh")}
        </button>
      </div>

      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold">{t("inventory.reorderAlertsTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("inventory.reorderAlertsHint")}</p>
        </div>
        {alerts === null ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : null}
        {alerts?.length === 0 ? (
          <div className="surface-card p-6 text-sm text-success">{t("inventory.reorderEmpty")}</div>
        ) : null}
        {alerts && alerts.length > 0 ? (
          <div className="surface-card overflow-hidden">
            {/* Its own scroll box: forty low items pushed the store's tabs off the page. */}
            <div className="max-h-80 overflow-auto">
            <table className="min-w-full border-collapse text-sm">
              <thead className="sticky top-0 bg-muted">
                <tr>
                  <th className="px-4 py-3 text-left">{t("inventory.col.item")}</th>
                  <th className="px-4 py-3 text-right">{t("inventory.col.currentStock")}</th>
                  <th className="px-4 py-3 text-right">{t("inventory.col.reorderLevel")}</th>
                </tr>
              </thead>
              <tbody>
                {alerts.map((item) => (
                  <tr key={item.item_id} className="border-b border-border last:border-none">
                    <td className="px-4 py-3 font-medium">{item.item_name}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-danger">
                      {formatQuantity(item.current_stock)}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {formatQuantity(item.reorder_level)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <div className="border-t border-border p-3">
              <button
                type="button"
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white"
                onClick={() => {
                  setIndentPrefill(alerts.map((item) => ({
                    item_id: item.item_id,
                    item_name: item.item_name,
                    // Whole units only: the store can't hand over part of one.
                    quantity_requested: String(Math.ceil(Number(shortfall(item.reorder_level, item.current_stock)))),
                  })));
                  setTab("indents");
                  stockMovement.current?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              >
                {t("inventory.raiseIndentForLowStock")}
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold">{t("inventory.batchExpiryTitle")}</h2>
        <ExpiryTracker refreshKey={stockVersion} />
      </section>

      {/*
        This was a warning panel explaining why receiving, indents and
        adjustments were absent: the mutations existed, but no supplier,
        stock-location, GRN, indent or adjustment LIST contract did, so the
        screen would have had to ask operators to paste UUIDs and would have
        given approvers no queue to work from. That diagnosis was exactly
        right. Those six reads now exist, so the panel is replaced by the
        workflows it was standing in for.
      */}
      <section ref={stockMovement} className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold">{t("inventory.stockMovementTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("inventory.stockMovementHint")}</p>
        </div>

        <div className="flex gap-1 border-b border-border">
          {STOCK_TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => setTab(entry.id)}
              className={`px-4 py-2 text-sm ${
                tab === entry.id
                  ? "border-b-2 border-primary font-medium text-primary"
                  : "text-muted-foreground"
              }`}
            >
              {t(entry.labelKey)}
            </button>
          ))}
        </div>

        {tab === "purchase-orders" ? <PurchaseOrderWorkspace /> : null}
        {tab === "grn" ? <GrnWorkspace onStockChange={stockChanged} /> : null}
        {tab === "transfers" ? <StockTransferWorkspace onStockChange={stockChanged} /> : null}
        {tab === "indents" ? <IndentWorkspace prefill={indentPrefill} onStockChange={stockChanged} /> : null}
        {tab === "adjustments" ? <AdjustmentWorkspace onStockChange={stockChanged} /> : null}
      </section>
    </div>
  );
}

export default function Page() {
  return (
    <ModuleCapabilityGate module="pharmacy">
      <Inventory />
    </ModuleCapabilityGate>
  );
}
