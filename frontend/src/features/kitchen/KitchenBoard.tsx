"use client";

/**
 * The kitchen board: every admitted patient by ward and bed, the diet in
 * force, and the chosen day's meals. Doctors and nurses set or stop a diet;
 * ward staff and the services supervisor record each meal. A patient with no
 * diet order is listed, not hidden, and a nil-by-mouth patient says so in red.
 * A failed load says so: an empty board would read as "nobody is admitted".
 */
import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { ApiError, formatDateTime, newIdempotencyKey } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { getWardLocations } from "@/lib/wardLocations";
import { useAuth } from "@/providers/auth-provider";

import {
  DIET_TYPES,
  MEAL_STATUSES,
  bulkRecordMeals,
  correctMeal,
  getDietHistory,
  getKitchenBoard,
  orderDiet,
  recordMeal,
  stopDiet,
  type BoardRow,
  type DietOrder,
  type DietType,
  type KitchenBoard as Board,
  type Meal,
  type MealRecord,
  type MealStatus,
} from "./api";

const MEAL_BADGE: Record<MealStatus, string> = {
  served: "bg-emerald-100 text-emerald-800",
  refused: "bg-amber-100 text-amber-900",
  not_served: "bg-red-100 text-red-800",
};

function istToday(): string {
  // The ward's calendar day, not UTC's: en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function dietLabel(
  dietKey: string,
  t: ReturnType<typeof useLocale>["t"],
): string {
  if (dietKey === "no_order") return t("kitchen.noOrder");
  if ((DIET_TYPES as readonly string[]).includes(dietKey)) {
    return t(`kitchen.diet.${dietKey}` as "kitchen.diet.normal");
  }
  return dietKey;
}

export function KitchenBoard() {
  const { t } = useLocale();
  const { user } = useAuth();
  const roles = user?.roles?.length ? user.roles : user?.role ? [user.role] : [];
  // The server is the authority on both; these only hide controls a role cannot use.
  const canOrder = roles.includes("doctor") || roles.includes("nurse");
  const canServe = roles.some((r) => ["nurse", "admin", "hod", "supervisor"].includes(r));

  const [day, setDay] = useState(istToday);
  const [wardId, setWardId] = useState<string>("");
  const [wards, setWards] = useState<{ id: string; name: string }[]>([]);
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showTally, setShowTally] = useState(true);
  const [showPrintSheet, setShowPrintSheet] = useState(false);

  // Bulk meal marking state
  const [bulkWardId, setBulkWardId] = useState<string>("");
  const [bulkMeal, setBulkMeal] = useState<Meal>("lunch");
  const [bulkKey, setBulkKey] = useState(newIdempotencyKey);
  const [bulkBusy, setBulkBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setBoard(await getKitchenBoard(day, wardId || null));
      setError(null);
    } catch (reason) {
      setBoard(null);
      setError(reason instanceof ApiError ? reason.message : t("kitchen.errLoad"));
    }
  }, [day, wardId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    getWardLocations()
      .then((list) => setWards(list.map((w) => ({ id: w.ward_id, name: w.ward_name }))))
      .catch(() => setWards([]));
  }, []);

  // Keep bulk ward selection aligned with the active filter (or first ward).
  useEffect(() => {
    if (wardId) {
      setBulkWardId(wardId);
    } else if (!bulkWardId && wards.length > 0) {
      setBulkWardId(wards[0].id);
    }
  }, [wardId, wards, bulkWardId]);

  const rows = board?.rows ?? [];
  const noOrder = rows.filter((row) => !row.diet).length;
  const npo = rows.filter((row) => row.diet?.diet_type === "npo").length;
  const dietTally = board?.diet_tally ?? {};
  const wardTally = board?.ward_tally ?? [];

  async function handleBulkServe() {
    if (!bulkWardId || bulkBusy) return;
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await bulkRecordMeals(
        { ward_id: bulkWardId, service_date: day, meal: bulkMeal },
        bulkKey,
      );
      setBulkKey(newIdempotencyKey());
      const mealName = t(`kitchen.meal.${bulkMeal}` as "kitchen.meal.lunch");
      const wardName = wards.find((w) => w.id === bulkWardId)?.name ?? "ward";
      setNotice(
        `${mealName} in ${wardName}: ${result.recorded} served, ${result.skipped_npo} skipped (NPO), ${result.already_recorded} already recorded.`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("kitchen.errSave"));
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <PageShell>
      <div className="print:hidden">
        <PageHeader
          title={t("kitchen.title")}
          subtitle={t("kitchen.intro")}
          actions={
            <>
              <RefreshButton onClick={() => void load()} loading={board === null && !error} />
              {board ? (
                <>
                  <button
                    type="button"
                    onClick={() => setShowTally((v) => !v)}
                    className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-xs font-medium hover:bg-muted"
                  >
                    {showTally ? "Hide production tally" : "Show production tally"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPrintSheet((v) => !v)}
                    className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-xs font-medium hover:bg-muted"
                  >
                    {showPrintSheet ? "Back to board" : "Printable tally & tray cards"}
                  </button>
                  {showPrintSheet ? (
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="inline-flex h-9 items-center rounded-md bg-primary px-3 text-xs font-medium text-white hover:opacity-95"
                    >
                      Print
                    </button>
                  ) : null}
                </>
              ) : null}
            </>
          }
        />
      </div>

      <div className="flex flex-wrap items-end gap-3 text-sm print:hidden">
        <label>
          <span className="text-xs font-medium text-muted-foreground">{t("kitchen.date")}</span>
          <input
            type="date"
            value={day}
            max={istToday()}
            onChange={(e) => e.target.value && setDay(e.target.value)}
            className="mt-1.5 block h-9 rounded-md border border-border bg-card px-2.5 text-sm"
          />
        </label>
        <label>
          <span className="text-xs font-medium text-muted-foreground">{t("kitchen.ward")}</span>
          <select
            value={wardId}
            onChange={(e) => setWardId(e.target.value)}
            className="mt-1.5 block h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm"
          >
            <option value="">{t("kitchen.allWards")}</option>
            {wards.map((ward) => (
              <option key={ward.id} value={ward.id}>
                {ward.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {canServe && board && wards.length > 0 && !showPrintSheet ? (
        <div className="flex flex-wrap items-end gap-2 rounded border border-border bg-muted/30 p-3 text-xs print:hidden">
          <span className="w-full font-medium text-sm">Bulk meal service</span>
          <label>
            <span className="block text-muted-foreground">{t("kitchen.ward")}</span>
            <select
              value={bulkWardId}
              onChange={(e) => setBulkWardId(e.target.value)}
              className="mt-1 rounded-md border border-border px-2 py-1.5"
            >
              <option value="">Choose ward…</option>
              {wards.map((ward) => (
                <option key={ward.id} value={ward.id}>
                  {ward.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="block text-muted-foreground">{t("kitchen.meal")}</span>
            <select
              value={bulkMeal}
              onChange={(e) => setBulkMeal(e.target.value as Meal)}
              className="mt-1 rounded-md border border-border px-2 py-1.5"
            >
              {board.meals.map((m) => (
                <option key={m} value={m}>
                  {t(`kitchen.meal.${m}` as "kitchen.meal.lunch")}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={bulkBusy || !bulkWardId}
            onClick={() => void handleBulkServe()}
            className="rounded-md bg-primary px-3 py-1.5 font-medium text-white disabled:opacity-50"
          >
            Mark all eligible in ward as Served
          </button>
          <span className="text-muted-foreground">Skips NPO patients and meals already recorded.</span>
        </div>
      ) : null}

      {error ? (
        <p className="text-sm text-danger print:hidden" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="text-sm text-success print:hidden" role="status">
          {notice}
        </p>
      ) : null}
      {board === null && !error ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : null}

      {board && showPrintSheet ? (
        <PrintableKitchenSheet board={board} />
      ) : board ? (
        <>
          <p className="text-sm">{t("kitchen.summary", { total: rows.length, noOrder, npo })}</p>
          {showTally && rows.length > 0 ? (
            <ProductionTallyCard dietTally={dietTally} wardTally={wardTally} />
          ) : null}
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("kitchen.empty")}</p>
          ) : (
            <ul className="space-y-2">
              {rows.map((row) => (
                <PatientRow
                  key={row.admission_id}
                  row={row}
                  day={board.service_date}
                  meals={board.meals}
                  canOrder={canOrder}
                  canServe={canServe}
                  onChanged={() => void load()}
                />
              ))}
            </ul>
          )}
        </>
      ) : null}
    </PageShell>
  );
}

function ProductionTallyCard({
  dietTally,
  wardTally,
}: {
  dietTally: Record<string, number>;
  wardTally: NonNullable<Board["ward_tally"]>;
}) {
  const { t } = useLocale();
  const dietEntries = Object.entries(dietTally).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-3 rounded border border-border p-4 text-xs">
      <p className="text-sm font-medium">Kitchen production sheet — active diet tally</p>
      <div className="flex flex-wrap gap-2">
        {dietEntries.map(([key, count]) => (
          <span
            key={key}
            className={`rounded px-2.5 py-1 font-medium ${
              key === "npo"
                ? "bg-red-100 text-red-800"
                : key === "no_order"
                  ? "bg-amber-100 text-amber-900"
                  : "bg-sky-100 text-sky-900"
            }`}
          >
            {dietLabel(key, t)}: {count}
          </span>
        ))}
      </div>
      {wardTally.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-1.5 pr-3 font-medium">Ward</th>
                <th className="py-1.5 pr-3 font-medium">Patients</th>
                <th className="py-1.5 pr-3 font-medium">NPO</th>
                <th className="py-1.5 pr-3 font-medium">No order</th>
                <th className="py-1.5 font-medium">Diet breakdown</th>
              </tr>
            </thead>
            <tbody>
              {wardTally.map((w) => (
                <tr key={w.ward_id} className="border-b border-border/50">
                  <td className="py-1.5 pr-3 font-medium">{w.ward_name}</td>
                  <td className="py-1.5 pr-3">{w.total_patients}</td>
                  <td className="py-1.5 pr-3 text-red-700">{w.npo_count}</td>
                  <td className="py-1.5 pr-3 text-amber-800">{w.no_order_count}</td>
                  <td className="py-1.5">
                    {Object.entries(w.diet_counts)
                      .sort((a, b) => b[1] - a[1])
                      .map(([k, c]) => `${dietLabel(k, t)} (${c})`)
                      .join(", ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function PrintableKitchenSheet({ board }: { board: Board }) {
  const { t } = useLocale();
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">Kitchen Production Sheet &amp; Tray Cards</h2>
        <p className="text-xs text-muted-foreground">Service date: {board.service_date}</p>
      </div>
      <ProductionTallyCard
        dietTally={board.diet_tally ?? {}}
        wardTally={board.ward_tally ?? []}
      />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {board.rows.map((row) => {
          const isNpo = row.diet?.diet_type === "npo";
          const allergies = row.recorded_allergies ?? [];
          return (
            <div
              key={row.admission_id}
              className={`break-inside-avoid rounded border p-3 text-xs ${
                isNpo ? "border-red-400 bg-red-50/40" : "border-border"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold">{row.patient_name ?? row.uhid ?? "—"}</p>
                  <p className="text-muted-foreground">
                    {row.ward_name} · {t("kitchen.bed", { bed: row.bed_number })}
                    {row.uhid ? ` · ${row.uhid}` : ""}
                  </p>
                </div>
                <span
                  className={`rounded px-2 py-0.5 font-semibold ${
                    isNpo
                      ? "bg-red-100 text-red-800"
                      : row.diet
                        ? "bg-sky-100 text-sky-900"
                        : "bg-amber-100 text-amber-900"
                  }`}
                >
                  {row.diet ? dietLabel(row.diet.diet_type, t) : t("kitchen.noOrder")}
                </span>
              </div>
              {row.diet?.instructions ? (
                <p className="mt-1.5 font-medium">Notes: {row.diet.instructions}</p>
              ) : null}
              {row.diet?.food_allergies ? (
                <p className="mt-1 font-semibold text-red-700">
                  {t("kitchen.allergies", { text: row.diet.food_allergies })}
                </p>
              ) : null}
              {allergies.length > 0 ? (
                <p className="mt-1 font-semibold text-red-700">
                  Recorded allergies:{" "}
                  {allergies
                    .map((a) => `${a.substance_text} (${a.allergen_type}, ${a.severity})`)
                    .join("; ")}
                </p>
              ) : null}
              {isNpo ? (
                <p className="mt-1 font-bold text-red-700">{t("kitchen.npoWarning")}</p>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PatientRow({
  row,
  day,
  meals,
  canOrder,
  canServe,
  onChanged,
}: {
  row: BoardRow;
  day: string;
  meals: Meal[];
  canOrder: boolean;
  canServe: boolean;
  onChanged: () => void;
}) {
  const { t } = useLocale();
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState<DietOrder[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [correctingMeal, setCorrectingMeal] = useState<MealRecord | null>(null);

  const isNpo = row.diet?.diet_type === "npo";
  const recorded = new Set(row.meals.map((m) => m.meal));
  const recordedAllergies = row.recorded_allergies ?? [];
  const foodAllergiesFromChart = recordedAllergies.filter((a) => a.allergen_type === "food");
  const otherAllergiesFromChart = recordedAllergies.filter((a) => a.allergen_type !== "food");

  async function toggleHistory() {
    if (history !== null) {
      setHistory(null);
      setHistoryError(null);
      return;
    }
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      setHistory(await getDietHistory(row.admission_id));
    } catch (cause) {
      setHistoryError(cause instanceof ApiError ? cause.message : t("kitchen.errLoad"));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function refreshHistoryIfOpen() {
    if (history !== null) {
      try {
        setHistory(await getDietHistory(row.admission_id));
      } catch {
        // Ignore silent refresh errors; main board reload reports errors.
      }
    }
  }

  return (
    <li className={`rounded border p-3 text-sm ${isNpo ? "border-red-300" : "border-border"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">{row.patient_name ?? row.uhid ?? "—"}</p>
          <p className="text-xs text-muted-foreground">
            {row.ward_name} · {t("kitchen.bed", { bed: row.bed_number })}
            {row.uhid ? ` · ${row.uhid}` : ""}
          </p>
        </div>
        <div className="text-right">
          {row.diet ? (
            <span
              className={`rounded px-2 py-0.5 text-xs font-medium ${
                isNpo ? "bg-red-100 text-red-800" : "bg-sky-100 text-sky-900"
              }`}
            >
              {t(`kitchen.diet.${row.diet.diet_type}` as "kitchen.diet.normal")}
            </span>
          ) : (
            <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
              {t("kitchen.noOrder")}
            </span>
          )}
          {row.diet?.instructions ? <p className="mt-1 text-xs">{row.diet.instructions}</p> : null}
          {row.diet?.food_allergies ? (
            <p className="text-xs font-medium text-red-700">
              {t("kitchen.allergies", { text: row.diet.food_allergies })}
            </p>
          ) : null}
          {foodAllergiesFromChart.length > 0 ? (
            <p className="text-xs font-semibold text-red-700">
              Chart food allergies:{" "}
              {foodAllergiesFromChart
                .map((a) => `${a.substance_text} (${a.severity})`)
                .join(", ")}
            </p>
          ) : null}
          {otherAllergiesFromChart.length > 0 ? (
            <p className="text-xs text-amber-900">
              Other allergies:{" "}
              {otherAllergiesFromChart
                .map((a) => `${a.substance_text} [${a.allergen_type}, ${a.severity}]`)
                .join(", ")}
            </p>
          ) : null}
          {isNpo ? <p className="text-xs font-semibold text-red-700">{t("kitchen.npoWarning")}</p> : null}
        </div>
      </div>

      {row.meals.length ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {meals
            .filter((m) => recorded.has(m))
            .map((meal) => {
              const record = row.meals.find((m) => m.meal === meal)!;
              return (
                <span
                  key={meal}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${MEAL_BADGE[record.status]}`}
                  title={record.notes ?? undefined}
                >
                  <span>
                    {t(`kitchen.meal.${meal}` as "kitchen.meal.lunch")}:{" "}
                    {t(`kitchen.status.${record.status}` as "kitchen.status.served")}
                  </span>
                  {canServe ? (
                    <button
                      type="button"
                      onClick={() =>
                        setCorrectingMeal(correctingMeal?.id === record.id ? null : record)
                      }
                      className="ml-1 underline opacity-80 hover:opacity-100"
                    >
                      Correct
                    </button>
                  ) : null}
                </span>
              );
            })}
        </div>
      ) : null}

      {correctingMeal && canServe ? (
        <MealCorrectionForm
          record={correctingMeal}
          isNpo={isNpo}
          onCancel={() => setCorrectingMeal(null)}
          onSaved={() => {
            setCorrectingMeal(null);
            onChanged();
          }}
        />
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-3">
        {canServe ? (
          <MealForm
            row={row}
            day={day}
            pending={meals.filter((m) => !recorded.has(m))}
            isNpo={isNpo}
            onSaved={onChanged}
          />
        ) : null}
        {canOrder ? (
          <button type="button" onClick={() => setEditing((v) => !v)} className="text-xs underline">
            {row.diet ? t("kitchen.changeDiet") : t("kitchen.setDiet")}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => void toggleHistory()}
          disabled={historyLoading}
          className="text-xs underline disabled:opacity-50"
        >
          {history !== null ? "Hide diet history" : "Diet history"}
        </button>
      </div>

      {editing && canOrder ? (
        <DietForm
          row={row}
          onSaved={() => {
            setEditing(false);
            void refreshHistoryIfOpen();
            onChanged();
          }}
        />
      ) : null}

      {historyError ? (
        <p className="mt-1 text-xs text-danger" role="alert">
          {historyError}
        </p>
      ) : null}
      {history !== null ? (
        <div className="mt-2 border-t border-border pt-2 text-xs text-muted-foreground">
          {history.length === 0 ? (
            <p>No diet orders recorded for this admission.</p>
          ) : (
            <ul className="space-y-1">
              {history.map((order) => (
                <li key={order.id}>
                  <span className="font-medium text-foreground">
                    {t(`kitchen.diet.${order.diet_type}` as "kitchen.diet.normal")}
                  </span>{" "}
                  ({order.status}) · started {formatDateTime(order.starts_at)}
                  {order.stopped_at ? ` · stopped ${formatDateTime(order.stopped_at)}` : ""}
                  {order.stop_reason ? ` · ${order.stop_reason}` : ""}
                  {order.instructions ? ` · ${order.instructions}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </li>
  );
}

function MealCorrectionForm({
  record,
  isNpo,
  onCancel,
  onSaved,
}: {
  record: MealRecord;
  isNpo: boolean;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const { t } = useLocale();
  const [status, setStatus] = useState<MealStatus>(
    isNpo && record.status === "served" ? "not_served" : record.status,
  );
  const [notes, setNotes] = useState(record.notes ?? "");
  const [correctionReason, setCorrectionReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isNpo && status === "served") {
      setStatus("not_served");
    }
  }, [isNpo, status]);

  const needsNotes = status === "not_served";
  const canSave = !busy && Boolean(correctionReason.trim()) && (!needsNotes || Boolean(notes.trim()));

  async function submit() {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      await correctMeal(record.id, {
        status,
        notes: notes.trim() || null,
        correction_reason: correctionReason.trim(),
      });
      onSaved();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("kitchen.errSave"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 space-y-2 rounded border border-border bg-muted/20 p-2.5 text-xs">
      <p className="font-medium">
        Correct {t(`kitchen.meal.${record.meal}` as "kitchen.meal.lunch")} entry
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Corrected outcome"
          value={status}
          onChange={(e) => setStatus(e.target.value as MealStatus)}
          className="rounded-md border border-border px-2 py-1"
        >
          {MEAL_STATUSES.filter((s) => !(isNpo && s === "served")).map((s) => (
            <option key={s} value={s}>
              {t(`kitchen.status.${s}` as "kitchen.status.served")}
            </option>
          ))}
        </select>
        <input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={500}
          placeholder={needsNotes ? t("kitchen.notServedReason") : t("kitchen.notes")}
          className="min-w-44 rounded-md border border-border px-2 py-1"
        />
        <input
          value={correctionReason}
          onChange={(e) => setCorrectionReason(e.target.value)}
          maxLength={500}
          placeholder="Reason for correction (required)"
          className="min-w-52 flex-1 rounded-md border border-border px-2 py-1"
        />
        <button
          type="button"
          disabled={!canSave}
          onClick={() => void submit()}
          className="rounded-md bg-primary px-3 py-1 font-medium text-white disabled:opacity-50"
        >
          {t("common.save")}
        </button>
        <button type="button" onClick={onCancel} className="underline">
          Cancel
        </button>
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function MealForm({
  row,
  day,
  pending,
  isNpo,
  onSaved,
}: {
  row: BoardRow;
  day: string;
  pending: Meal[];
  isNpo: boolean;
  onSaved: () => void;
}) {
  const { t } = useLocale();
  const [meal, setMeal] = useState<Meal | "">("");
  const [status, setStatus] = useState<MealStatus>(isNpo ? "not_served" : "served");
  const [notes, setNotes] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needsReason = status === "not_served";

  // Sync status whenever isNpo changes so a patient switched to NPO never submits stale "served".
  useEffect(() => {
    setStatus(isNpo ? "not_served" : "served");
  }, [isNpo]);

  if (pending.length === 0) return <p className="text-xs text-muted-foreground">{t("kitchen.allRecorded")}</p>;

  async function submit() {
    if (!meal || busy || (needsReason && !notes.trim())) return;
    setBusy(true);
    setError(null);
    try {
      await recordMeal(
        { admission_id: row.admission_id, service_date: day, meal, status, notes: notes.trim() || null },
        key,
      );
      setMeal("");
      setNotes("");
      setKey(newIdempotencyKey());
      onSaved();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("kitchen.errSave"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label={t("kitchen.meal")}
        value={meal}
        onChange={(e) => setMeal(e.target.value as Meal | "")}
        className="rounded-md border border-border px-2 py-1 text-xs"
      >
        <option value="">{t("kitchen.recordMeal")}…</option>
        {pending.map((m) => (
          <option key={m} value={m}>
            {t(`kitchen.meal.${m}` as "kitchen.meal.lunch")}
          </option>
        ))}
      </select>
      {meal ? (
        <>
          <select
            aria-label={t("kitchen.outcome")}
            value={status}
            onChange={(e) => setStatus(e.target.value as MealStatus)}
            className="rounded-md border border-border px-2 py-1 text-xs"
          >
            {MEAL_STATUSES.filter((s) => !(isNpo && s === "served")).map((s) => (
              <option key={s} value={s}>
                {t(`kitchen.status.${s}` as "kitchen.status.served")}
              </option>
            ))}
          </select>
          <input
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={500}
            placeholder={needsReason ? t("kitchen.notServedReason") : t("kitchen.notes")}
            className="min-w-48 rounded-md border border-border px-2 py-1 text-xs"
          />
          <button
            type="button"
            disabled={busy || (needsReason && !notes.trim())}
            onClick={() => void submit()}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
          >
            {t("common.save")}
          </button>
        </>
      ) : null}
      {error ? (
        <p className="w-full text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DietForm({ row, onSaved }: { row: BoardRow; onSaved: () => void }) {
  const { t } = useLocale();
  const [dietType, setDietType] = useState<DietType>(row.diet?.diet_type ?? "normal");
  const [instructions, setInstructions] = useState(row.diet?.instructions ?? "");
  const [allergies, setAllergies] = useState(row.diet?.food_allergies ?? "");
  const [stopReason, setStopReason] = useState("");
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needsInstructions = dietType === "other";

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setKey(newIdempotencyKey());
      onSaved();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("kitchen.errSave"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 grid gap-2 rounded border border-border p-3 md:grid-cols-4">
      <label className="text-xs">
        <span className="text-muted-foreground">{t("kitchen.dietType")}</span>
        <select
          value={dietType}
          onChange={(e) => setDietType(e.target.value as DietType)}
          className="mt-1 w-full rounded-md border border-border px-2 py-1"
        >
          {DIET_TYPES.map((d) => (
            <option key={d} value={d}>
              {t(`kitchen.diet.${d}` as "kitchen.diet.normal")}
            </option>
          ))}
        </select>
      </label>
      <label className="text-xs md:col-span-2">
        <span className="text-muted-foreground">{t("kitchen.instructions")}</span>
        <input
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          maxLength={1000}
          className="mt-1 w-full rounded-md border border-border px-2 py-1"
        />
      </label>
      <label className="text-xs">
        <span className="text-muted-foreground">{t("kitchen.foodAllergies")}</span>
        <input
          value={allergies}
          onChange={(e) => setAllergies(e.target.value)}
          maxLength={500}
          className="mt-1 w-full rounded-md border border-border px-2 py-1"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2 md:col-span-4">
        <button
          type="button"
          disabled={busy || (needsInstructions && !instructions.trim())}
          onClick={() =>
            void run(() =>
              orderDiet(
                {
                  admission_id: row.admission_id,
                  diet_type: dietType,
                  instructions: instructions.trim() || null,
                  food_allergies: allergies.trim() || null,
                },
                key,
              ),
            )
          }
          className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
        >
          {t("common.save")}
        </button>
        {row.diet ? (
          <>
            <input
              value={stopReason}
              onChange={(e) => setStopReason(e.target.value)}
              maxLength={500}
              placeholder={t("kitchen.stopReason")}
              className="min-w-48 rounded-md border border-border px-2 py-1 text-xs"
            />
            <button
              type="button"
              disabled={busy || !stopReason.trim()}
              onClick={() => void run(() => stopDiet(row.diet!.id, stopReason.trim(), key))}
              className="text-xs underline disabled:opacity-50"
            >
              {t("kitchen.stopDiet")}
            </button>
          </>
        ) : null}
      </div>
      {error ? (
        <p className="text-xs text-danger md:col-span-4" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
