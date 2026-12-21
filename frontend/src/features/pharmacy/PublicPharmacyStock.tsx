"use client";

/**
 * What a pharmacy can dispense now, for anyone who scans the QR code at its
 * counter. No login; medicine names, quantities, nearest expiry and MRP only.
 *
 * Plain fetch, not the shared api() client: that client attaches a session
 * and redirects to login on 401, neither of which applies to a public page.
 */
import { useEffect, useMemo, useState } from "react";

import { API_BASE_URL, formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";

type StockStatus = "in_stock" | "low" | "out";

interface StockItem {
  name: string;
  form: string | null;
  available: number;
  status: StockStatus;
  nearest_expiry: string | null;
  mrp: string | null;
}

interface PharmacyStock {
  facility_id: string;
  name: string;
  district: string | null;
  generated_at: string;
  items: StockItem[];
  in_stock: number;
  low: number;
  out: number;
  note: string;
}

const STATUS_STYLE: Record<StockStatus, string> = {
  in_stock: "bg-emerald-100 text-emerald-800 border-emerald-300",
  low: "bg-amber-100 text-amber-900 border-amber-300",
  out: "bg-red-100 text-red-800 border-red-300",
};

const STATUS_KEY = { in_stock: "stock.inStock", low: "stock.low", out: "stock.out" } as const;

const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });

const DOSAGE_FORM_KEY: Record<string, MessageKey> = {
  tablet: "monitor.form.tablet",
  capsule: "monitor.form.capsule",
  injection: "monitor.form.injection",
  syrup: "monitor.form.syrup",
  suspension: "monitor.form.suspension",
  drops: "monitor.form.drops",
  ointment: "monitor.form.ointment",
  cream: "monitor.form.cream",
  gel: "monitor.form.gel",
  powder: "monitor.form.powder",
  inhaler: "monitor.form.inhaler",
  consumable: "monitor.form.consumable",
  "iv fluid": "monitor.form.iv_fluid",
  iv_fluid: "monitor.form.iv_fluid",
  solution: "monitor.form.solution",
  lotion: "monitor.form.lotion",
  suppository: "monitor.form.suppository",
  patch: "monitor.form.patch",
  spray: "monitor.form.spray",
  sachet: "monitor.form.sachet",
  other: "monitor.form.other",
};

function formatDosageForm(form: string | null, t: ReturnType<typeof useLocale>["t"]): string | null {
  if (!form) return null;
  const key = DOSAGE_FORM_KEY[form.trim().toLowerCase().replaceAll("_", " ")] ?? DOSAGE_FORM_KEY[form.trim().toLowerCase()];
  return key ? t(key) : form;
}

export function PublicPharmacyStock({ facilityId }: { facilityId: string }) {
  const { locale, setLocale, t } = useLocale();
  const [data, setData] = useState<PharmacyStock | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "missing" | "error">("loading");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StockStatus | "all">("all");

  useEffect(() => {
    let current = true;
    fetch(`${API_BASE_URL}/public/pharmacy-stock/${encodeURIComponent(facilityId)}`)
      .then(async (response) => {
        if (!current) return;
        if (response.status === 404 || response.status === 422) {
          setState("missing");
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as { success?: boolean; data?: PharmacyStock } | PharmacyStock;
        const unwrapped = body && typeof body === "object" && "data" in body && "success" in body ? body.data : body;
        setData(unwrapped as PharmacyStock);
        setState("ok");
      })
      .catch(() => current && setState("error"));
    return () => {
      current = false;
    };
  }, [facilityId]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (data?.items ?? []).filter(
      (item) => (filter === "all" || item.status === filter) && (!needle || item.name.toLowerCase().includes(needle)),
    );
  }, [data, query, filter]);

  const languageSwitcher = (
    <div className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/80 bg-muted/40 p-1 text-xs">
      <button
        type="button"
        onClick={() => setLocale("en")}
        aria-pressed={locale === "en"}
        aria-label={t("nav.switchToEnglish")}
        className={`rounded-full px-2.5 py-0.5 font-medium transition-colors ${
          locale === "en" ? "bg-primary text-primary-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
        }`}
      >
        {t("common.ui.english")}
      </button>
      <button
        type="button"
        onClick={() => setLocale("hi")}
        aria-pressed={locale === "hi"}
        aria-label={t("nav.switchToHindi")}
        className={`rounded-full px-2.5 py-0.5 font-medium transition-colors ${
          locale === "hi" ? "bg-primary text-primary-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
        }`}
      >
        हिंदी
      </button>
    </div>
  );

  if (state !== "ok" || !data) {
    const message =
      state === "loading" ? t("common.loading") : state === "missing" ? t("stock.notPublished") : t("stock.errLoad");
    return (
      <main className="mx-auto max-w-3xl space-y-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-semibold">{t("stock.title")}</h1>
          {languageSwitcher}
        </div>
        <p className={state === "loading" ? "text-sm text-muted-foreground" : "text-sm text-danger"} role={state === "loading" ? undefined : "alert"}>
          {message}
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-4xl space-y-4 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">
            {data.name} · {t("stock.title")}
          </h1>
          <p className="text-xs text-muted-foreground">
            {[data.district, t("stock.updated", { time: formatDateTime(data.generated_at, "Asia/Kolkata", locale) })].filter(Boolean).join(" · ")}
          </p>
        </div>
        {languageSwitcher}
      </header>

      <div className="grid grid-cols-3 gap-2">
        {(["in_stock", "low", "out"] as const).map((status) => (
          <button
            key={status}
            type="button"
            onClick={() => setFilter(filter === status ? "all" : status)}
            aria-pressed={filter === status}
            className={`rounded-lg border p-3 text-left ${STATUS_STYLE[status]} ${filter === status ? "ring-2 ring-offset-1" : ""}`}
          >
            <p className="text-xs">{t(STATUS_KEY[status])}</p>
            <p className="text-2xl font-semibold tabular-nums">{data[status === "in_stock" ? "in_stock" : status]}</p>
          </button>
        ))}
      </div>

      <input
        id="public-pharmacy-stock-search"
        name="medicine_search"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t("stock.search")}
        aria-label={t("stock.search")}
        className="w-full rounded-md border border-border px-3 py-2 text-sm"
      />

      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("stock.none")}</p>
      ) : (
        <div className="overflow-x-auto rounded border border-border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("stock.colMedicine")}</th>
                <th className="px-3 py-2 text-right">{t("stock.colAvailable")}</th>
                <th className="px-3 py-2">{t("stock.colStatus")}</th>
                <th className="hidden px-3 py-2 sm:table-cell">{t("stock.colExpiry")}</th>
                <th className="hidden px-3 py-2 text-right sm:table-cell">{t("stock.colMrp")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => (
                <tr key={item.name} className="border-t border-border">
                  <td className="px-3 py-2">
                    <span className="font-medium">{item.name}</span>
                    {item.form ? <span className="ml-1 text-xs text-muted-foreground">{formatDosageForm(item.form, t)}</span> : null}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{item.available}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[item.status]}`}>
                      {t(STATUS_KEY[item.status])}
                    </span>
                  </td>
                  <td className="hidden px-3 py-2 tabular-nums sm:table-cell">{formatDate(item.nearest_expiry, locale)}</td>
                  <td className="hidden px-3 py-2 text-right tabular-nums sm:table-cell">
                    {item.mrp === null ? "—" : rupees.format(Number(item.mrp))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{data.note}</p>
    </main>
  );
}
