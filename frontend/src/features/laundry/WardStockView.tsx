"use client";

/**
 * How much linen each ward should have, what is at the laundry, what was lost,
 * and so what should be in the ward. A supervisor, HOD or admin sets the
 * levels; a nurse reads them.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, formatDateTime, newIdempotencyKey } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

import { LINEN_ITEM_TYPES, getWardStock, saveWardLevels, type LinenItemType, type WardStock } from "./api";

type Level = { item_type: LinenItemType; par_quantity: number };

export function WardStockView({ wards, wardsState, version, canEdit }: {
  wards: { id: string; name: string }[];
  wardsState: "loading" | "ready" | "failed";
  /** A new number reads the ward again. */
  version: number;
  canEdit: boolean;
}) {
  const { t } = useLocale();
  const [chosen, setChosen] = useState("");
  const wardId = chosen || wards[0]?.id || "";

  if (wardsState === "loading") return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (wardsState === "failed") return <p className="text-sm text-danger" role="alert">{t("laundry.stock.errWards")}</p>;
  if (!wards.length) return <p className="text-sm text-muted-foreground">{t("laundry.stock.noWards")}</p>;
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">{t("laundry.stock.intro")}</p>
      <label className="inline-block">
        <span className="text-muted-foreground">{t("laundry.ward")}</span>
        <select value={wardId} onChange={(e) => setChosen(e.target.value)}
          className="mt-1 block rounded-md border border-border px-2 py-1.5">
          {wards.map((ward) => <option key={ward.id} value={ward.id}>{ward.name}</option>)}
        </select>
      </label>
      <StockTable key={`${wardId}/${version}`} wardId={wardId} canEdit={canEdit} />
    </div>
  );
}

function StockTable({ wardId, canEdit }: { wardId: string; canEdit: boolean }) {
  const { t } = useLocale();
  const [stock, setStock] = useState<WardStock | null>(null);
  const [typed, setTyped] = useState<Partial<Record<LinenItemType, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // One key for one set of levels, so pressing Save again after a lost
  // connection is recognised as the same save.
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setStock(await getWardStock(wardId));
      setError(null);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("laundry.stock.errLoad"));
    }
  }, [wardId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const label = (item: LinenItemType) => t(`laundry.item.${item}` as "laundry.item.other");

  async function save(levels: Level[]) {
    const body = JSON.stringify(levels);
    if (attempt.current?.body !== body) attempt.current = { body, key: newIdempotencyKey() };
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      setStock(await saveWardLevels(wardId, levels, attempt.current.key));
      attempt.current = null;
      setTyped((now) => ({ ...now, ...Object.fromEntries(levels.map((level) => [level.item_type, undefined])) }));
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("laundry.errSave"));
    } finally {
      setBusy(false);
    }
  }

  function saveTyped() {
    const levels: Level[] = [];
    for (const item of LINEN_ITEM_TYPES) {
      const text = typed[item];
      if (text === undefined) continue;
      const quantity = Number(text.trim() || "0");
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 5000) {
        setSaved(false);
        setError(t("laundry.stock.errNumber", { item: label(item) }));
        return;
      }
      const current = stock?.items.find((line) => line.item_type === item)?.par_quantity ?? 0;
      if (quantity !== current) levels.push({ item_type: item, par_quantity: quantity });
    }
    if (levels.length) void save(levels);
    else setError(t("laundry.stock.errNothing"));
  }

  if (!stock) {
    return error
      ? <p className="text-sm text-danger" role="alert">{error}</p>
      : <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  }

  const byItem = new Map(stock.items.map((line) => [line.item_type, line]));
  const items = canEdit ? LINEN_ITEM_TYPES : LINEN_ITEM_TYPES.filter((item) => byItem.has(item));

  return (
    <div className="space-y-3">
      {items.length === 0 ? <p className="text-muted-foreground">{t("laundry.stock.none")}</p> : (
        <div className="overflow-x-auto rounded border border-border">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                <th className="p-2 font-medium">{t("laundry.stock.item")}</th>
                <th className="p-2 font-medium">{t("laundry.stock.level")}</th>
                <th className="p-2 font-medium">{t("laundry.stock.atLaundry")}</th>
                <th className="p-2 font-medium">{t("laundry.stock.lost")}</th>
                <th className="p-2 font-medium">{t("laundry.stock.inWard")}</th>
                {canEdit ? <th className="p-2"><span className="sr-only">{t("receptionist.action")}</span></th> : null}
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const line = byItem.get(item);
                const level = line?.par_quantity ?? null;
                const lost = line?.lost ?? 0;
                return (
                  <tr key={item} className="border-b border-border/50">
                    <td className="p-2 font-medium">{label(item)}</td>
                    <td className="p-2">
                      {canEdit ? (
                        <input inputMode="numeric" aria-label={`${label(item)}: ${t("laundry.stock.level")}`}
                          value={typed[item] ?? level?.toString() ?? ""} disabled={busy}
                          onChange={(e) => { setSaved(false); setTyped((now) => ({ ...now, [item]: e.target.value })); }}
                          className="w-20 rounded-md border border-border px-2 py-1" />
                      ) : level ?? t("laundry.stock.notSet")}
                    </td>
                    <td className="p-2">{line?.at_laundry ?? 0}</td>
                    <td className={`p-2 ${lost > 0 ? "font-semibold text-red-700" : ""}`}>
                      {level === null ? "—" : lost}
                      {lost > 0 && line?.set_at ? (
                        <span className="ml-1 font-normal text-muted-foreground">
                          {t("laundry.stock.since", { date: formatDateTime(line.set_at) })}
                        </span>
                      ) : null}
                    </td>
                    <td className={`p-2 ${line?.in_ward === 0 ? "font-semibold text-red-700" : ""}`}>{line?.in_ward ?? "—"}</td>
                    {canEdit ? (
                      <td className="p-2">
                        {level !== null && lost > 0 ? (
                          <button type="button" disabled={busy} className="underline disabled:opacity-50"
                            onClick={() => void save([{ item_type: item, par_quantity: level }])}>
                            {t("laundry.stock.replaced")}
                          </button>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {canEdit ? (
        <button type="button" disabled={busy} onClick={saveTyped}
          className="rounded-md bg-primary px-3 py-1.5 font-medium text-white disabled:opacity-50">
          {t("laundry.stock.save")}
        </button>
      ) : null}
      {error ? <p className="text-danger" role="alert">{error}</p> : null}
      {saved ? <p className="text-success" role="status">{t("laundry.stock.saved")}</p> : null}
    </div>
  );
}
