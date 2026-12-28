"use client";

/**
 * One stay's diet orders and meals beside the board, so a long stay does not
 * stretch the patient's card. Meals open on the ones worth a look (refused,
 * not served, or corrected); a stay with weeks of served trays would bury them.
 */
import { useEffect, useState } from "react";

import { Drawer } from "@/components/ui/Drawer";
import { formatDateTime } from "@/lib/api";
import { dayOfStay, formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

import {
  getDietHistory,
  getMealHistory,
  type BoardRow,
  type DietHistoryEntry,
  type MealHistoryEntry,
  type MealStatus,
} from "./api";

export const MEAL_BADGE: Record<MealStatus, string> = {
  served: "bg-emerald-100 text-emerald-800",
  refused: "bg-amber-100 text-amber-900",
  not_served: "bg-red-100 text-red-800",
};

type T = ReturnType<typeof useLocale>["t"];

/** "3 refused · 2 not served · 1 corrected", or nothing when every meal went as it should. */
export function stayProblems(stay: BoardRow["stay"], t: T): string {
  return [
    stay.refused ? t("kitchen.stay.refused", { n: stay.refused }) : null,
    stay.not_served ? t("kitchen.stay.notServed", { n: stay.not_served }) : null,
    stay.corrected ? t("kitchen.stay.corrected", { n: stay.corrected }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function isProblemMeal(meal: MealHistoryEntry): boolean {
  return meal.status !== "served" || meal.corrected_at !== null;
}

function byDay(meals: MealHistoryEntry[]): [string, MealHistoryEntry[]][] {
  const days = new Map<string, MealHistoryEntry[]>();
  for (const meal of meals) days.set(meal.service_date, [...(days.get(meal.service_date) ?? []), meal]);
  return [...days.entries()];
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`text-sm font-medium ${tone ?? ""}`}>{value}</dd>
    </div>
  );
}

export function DietHistoryPanel({ row, onClose }: { row: BoardRow; onClose: () => void }) {
  const { locale, t } = useLocale();
  const [tab, setTab] = useState<"orders" | "meals">("orders");
  const [orders, setOrders] = useState<DietHistoryEntry[] | null>(null);
  const [meals, setMeals] = useState<MealHistoryEntry[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [failed, setFailed] = useState(false);

  // The board hands over a new row when a diet or meal is saved, and the history follows it.
  useEffect(() => {
    let current = true;
    setFailed(false);
    Promise.all([getDietHistory(row.admission_id), getMealHistory(row.admission_id)])
      .then(([orderList, mealList]) => {
        if (!current) return;
        setOrders(orderList);
        setMeals(mealList);
      })
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [row]);

  const problems = (meals ?? []).filter(isProblemMeal);
  const shownMeals = showAll ? (meals ?? []) : problems;
  const summary = stayProblems(row.stay, t);
  const tabClass = (id: string) =>
    `-mb-px border-b-2 px-3 py-2 text-sm ${tab === id ? "border-primary font-semibold" : "border-transparent text-muted-foreground hover:text-foreground"}`;

  return (
    <Drawer
      open
      onClose={onClose}
      title={t("kitchen.history.title", { name: row.patient_name ?? row.uhid ?? "—" })}
      subtitle={[row.ward_name, t("kitchen.bed", { bed: row.bed_number }), row.uhid].filter(Boolean).join(" · ")}
    >
      <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3 sm:grid-cols-3">
        <Fact
          label={t("kitchen.history.admitted")}
          value={`${formatDate(row.admitted_at, locale)} (${t("ipd.dayOfStay", { n: dayOfStay(row.admitted_at) })})`}
        />
        <Fact
          label={t("kitchen.history.currentDiet")}
          value={row.diet ? t(`kitchen.diet.${row.diet.diet_type}`) : t("kitchen.noOrder")}
        />
        <Fact label={t("kitchen.history.thisStay")} value={summary || t("kitchen.history.nothingMissed")} />
      </dl>

      <div role="tablist" aria-label={t("kitchen.history.tabs")} className="mt-4 flex border-b border-border">
        <button type="button" role="tab" aria-selected={tab === "orders"} className={tabClass("orders")} onClick={() => setTab("orders")}>
          {t("kitchen.history.ordersTab", { n: orders?.length ?? "…" })}
        </button>
        <button type="button" role="tab" aria-selected={tab === "meals"} className={tabClass("meals")} onClick={() => setTab("meals")}>
          {t("kitchen.history.mealsTab")}
        </button>
      </div>

      <div role="tabpanel" className="pt-3 text-sm">
        {failed ? (
          <p className="text-danger" role="alert">
            {t("kitchen.history.errLoad")}
          </p>
        ) : null}
        {!orders || !meals ? (
          failed ? null : <p className="text-muted-foreground">{t("common.loading")}</p>
        ) : tab === "orders" ? (
          orders.length === 0 ? (
            <p className="text-muted-foreground">{t("kitchen.history.noOrders")}</p>
          ) : (
            <ul className="space-y-3">
              {orders.map((order) => (
                <li key={order.id} className="rounded-lg border border-border p-3">
                  <p className="font-medium">
                    {t(`kitchen.diet.${order.diet_type}`)}
                    <span
                      className={`ml-2 rounded px-1.5 py-0.5 text-xs ${order.status === "active" ? "bg-emerald-100 text-emerald-800" : "bg-muted text-muted-foreground"}`}
                    >
                      {order.status === "active" ? t("kitchen.history.active") : t("kitchen.history.stopped")}
                    </span>
                  </p>
                  {order.instructions ? <p className="mt-1">{order.instructions}</p> : null}
                  {order.food_allergies ? (
                    <p className="mt-1 text-red-700">{t("kitchen.allergies", { text: order.food_allergies })}</p>
                  ) : null}
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("kitchen.history.startedBy", {
                      time: formatDateTime(order.starts_at, "Asia/Kolkata", locale),
                      name: order.ordered_by_name ?? "—",
                    })}
                  </p>
                  {order.stopped_at ? (
                    <p className="text-xs text-muted-foreground">
                      {t("kitchen.history.stoppedBy", {
                        time: formatDateTime(order.stopped_at, "Asia/Kolkata", locale),
                        name: order.stopped_by_name ?? "—",
                      })}
                      {order.stop_reason ? ` · ${order.stop_reason}` : ""}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                {showAll ? t("kitchen.history.showingAll", { n: meals.length }) : t("kitchen.history.showingProblems")}
              </p>
              {meals.length > problems.length ? (
                <button type="button" className="text-xs font-medium text-primary underline" onClick={() => setShowAll((all) => !all)}>
                  {showAll ? t("kitchen.history.showProblems") : t("kitchen.history.showAll", { n: meals.length })}
                </button>
              ) : null}
            </div>
            {shownMeals.length === 0 ? (
              <p className="text-muted-foreground">
                {meals.length === 0 ? t("kitchen.history.noMeals") : t("kitchen.history.noProblems")}
              </p>
            ) : (
              byDay(shownMeals).map(([day, list]) => (
                <section key={day}>
                  <h3 className="mb-1 text-xs font-semibold text-muted-foreground">{formatDate(day, locale)}</h3>
                  <ul className="divide-y divide-border rounded-lg border border-border">
                    {list.map((meal) => (
                      <li key={meal.id} className="space-y-0.5 p-3">
                        <p className="font-medium">
                          {t(`kitchen.meal.${meal.meal}`)}
                          <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${MEAL_BADGE[meal.status]}`}>
                            {t(`kitchen.status.${meal.status}`)}
                          </span>
                        </p>
                        {meal.notes ? <p>{meal.notes}</p> : null}
                        {meal.corrected_at && meal.corrected_from ? (
                          <p className="text-xs">
                            {meal.corrected_from === meal.status
                              ? t("kitchen.history.editedBy", {
                                  name: meal.corrected_by_name ?? "—",
                                  time: formatDateTime(meal.corrected_at, "Asia/Kolkata", locale),
                                })
                              : t("kitchen.history.correctedFrom", {
                                  from: t(`kitchen.status.${meal.corrected_from}`),
                                  name: meal.corrected_by_name ?? "—",
                                  time: formatDateTime(meal.corrected_at, "Asia/Kolkata", locale),
                                })}
                            {meal.correction_reason ? ` · ${meal.correction_reason}` : ""}
                          </p>
                        ) : null}
                        <p className="text-xs text-muted-foreground">
                          {t("kitchen.history.recordedBy", {
                            name: meal.recorded_by_name ?? "—",
                            time: formatDateTime(meal.recorded_at, "Asia/Kolkata", locale),
                          })}
                        </p>
                      </li>
                    ))}
                  </ul>
                </section>
              ))
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}
