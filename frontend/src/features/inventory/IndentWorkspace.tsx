"use client";

/**
 * Department indents: request → HOD approval → pharmacy issue.
 *
 * Three roles, three steps, and the endpoints gate them differently:
 *   create  — pharmacist, admin, hod, nurse, doctor (a ward raises the request)
 *   approve — the department's HOD, or an admin when the HOD raised it;
 *             a refusal needs a reason, which the card then shows
 *   cancel  — whoever raised it, until it is decided
 *   issue   — pharmacist, admin (the store hands the goods over)
 *
 * The buttons follow those gates rather than showing everything and letting the
 * server refuse. A user who is shown an action they cannot take learns to
 * distrust the screen.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { TablePager } from "@/components/tables/TablePager";
import { Modal } from "@/components/ui/Modal";
import { toast } from "@/components/ui/toast";
import { listDepartments } from "@/features/admin/api/departments";
import type { Department } from "@/features/admin/api/departments";
import { searchMedicines } from "@/features/pharmacy/api";
import type { MedicineSearchResult } from "@/features/pharmacy/types";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { ApiError, formatDateTime } from "@/lib/api";
import { formatQuantity } from "@/lib/format-quantity";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { usePagedRows } from "@/lib/use-paged-rows";

import { cancelIndent, createIndent, decideIndent, issueIndent, listIndents } from "./api";
import type { IndentListRow } from "./types";

export interface DraftLine {
  item_id: string;
  item_name: string;
  /** Tablet, vial, strip: what the quantity counts. */
  unit?: string | null;
  quantity_requested: string;
}

const INDENT_STATUS: Record<string, MessageKey> = {
  requested: "inventory.indent.status.requested",
  approved: "inventory.indent.status.approved",
  rejected: "inventory.indent.status.rejected",
  issued: "inventory.indent.status.issued",
  cancelled: "inventory.indent.status.cancelled",
};

const STATUS_CLASS: Record<string, string> = {
  requested: "bg-amber-100 text-amber-900",
  approved: "bg-blue-100 text-blue-800",
  rejected: "bg-red-100 text-red-800",
  issued: "bg-green-100 text-green-800",
  cancelled: "bg-gray-100 text-gray-700",
};

/** The server's limit too: a slip like 99999999 is a request nobody can fill. */
const MAX_QUANTITY = 100_000;
/** The store hands over whole tablets, vials and packs. */
const WHOLE = /^[1-9]\d{0,9}$/;

/**
 * `prefill`: lines handed over from the reorder alerts ("Raise indent for low
 * stock"). The tester looked for a way to raise an indent from the low-stock
 * list and found none (QA 10 Oct 2026); the form below was a separate tab.
 */
export function IndentWorkspace({
  prefill,
  onStockChange,
}: { prefill?: DraftLine[]; onStockChange?: () => void } = {}) {
  const { t, locale, localizeField } = useLocale();
  const { user } = useCurrentUser();
  const roles = user?.roles ?? [];
  const isHod = roles.includes("hod");
  const canIssue = roles.includes("pharmacist") || roles.includes("admin");
  const canDecide = isHod || roles.includes("admin");
  const isHodDeptLocked = isHod && !canIssue && Boolean(user?.department?.id);
  const hodDepartmentId = user?.department?.id ?? "";
  const meId = user?.id ?? null;

  const [rows, setRows] = useState<IndentListRow[] | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Everyone starts on their own department; only a department head is held to it.
  const [chosenDepartment, setDepartmentId] = useState<string | null>(null);
  const departmentId = isHodDeptLocked ? hodDepartmentId : (chosenDepartment ?? hodDepartmentId);
  const [refusing, setRefusing] = useState<IndentListRow | null>(null);
  const [refusal, setRefusal] = useState("");
  const [cancelling, setCancelling] = useState<IndentListRow | null>(null);
  const [lines, setLines] = useState<DraftLine[]>(() => prefill ?? []);
  useEffect(() => {
    if (prefill && prefill.length) setLines(prefill);
  }, [prefill]);
  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<MedicineSearchResult[]>([]);

  const reload = useCallback(async () => {
    try {
      const [indents, depts] = await Promise.all([listIndents(), listDepartments()]);
      setRows(indents);
      setDepartments(depts.items);
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("inventory.err.loadIndents"));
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

  const hasInvalidQuantity = lines.some(
    (l) => !WHOLE.test(l.quantity_requested.trim()) || Number(l.quantity_requested) > MAX_QUANTITY,
  );

  const submit = async () => {
    if (!departmentId || lines.length === 0 || hasInvalidQuantity) {
      setError(t("inventory.indent.qtyRequiredError"));
      return;
    }
    setBusy(true);
    try {
      await createIndent({
        department_id: departmentId,
        items: lines.map((l) => ({
          item_id: l.item_id,
          quantity_requested: l.quantity_requested.trim(),
        })),
      });
      setDepartmentId(null);
      setLines([]);
      setError(null);
      toast.success(t("inventory.indent.raisedToast"));
      await reload();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("inventory.err.raiseIndent"));
    } finally {
      setBusy(false);
    }
  };

  const act = async (fn: () => Promise<unknown>, failure: string, success?: string) => {
    setBusy(true);
    try {
      await fn();
      setRefusing(null);
      setCancelling(null);
      if (success) toast.success(success);
      await reload();
    } catch (reason) {
      const text = reason instanceof ApiError ? reason.message : failure;
      setError(text);
      // The line above the form is out of sight from a card further down.
      toast.error(text);
    } finally {
      setBusy(false);
    }
  };

  // HOD may raise indents too (POST /pharmacy/indents allows it); hiding the
  // form left a department head with no way to request stock (QA Dec 2026).
  const canRaise =
    isHod ||
    roles.includes("pharmacist") ||
    roles.includes("admin") ||
    roles.includes("nurse") ||
    roles.includes("doctor");

  // HODs see the full history too: decisions waiting on them first, then
  // everything else (approved, rejected, issued), newest first.
  const visibleRows = useMemo(() => {
    if (!rows) return null;
    if (!isHod) return rows;
    const waiting = rows.filter((row) => row.status === "requested");
    const rest = rows.filter((row) => row.status !== "requested");
    return [...waiting, ...rest];
  }, [isHod, rows]);
  const pendingCount =
    rows?.filter((row) => row.status === "requested" && (!meId || row.created_by !== meId)).length ??
    0;

  const paged = usePagedRows(visibleRows ?? []);

  const selectableDepartments = useMemo(
    () => (isHodDeptLocked ? departments.filter((d) => d.id === hodDepartmentId) : departments),
    [departments, isHodDeptLocked, hodDepartmentId],
  );

  const departmentById = useMemo(
    () => new Map(departments.map((dept) => [dept.id, dept])),
    [departments],
  );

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

      {canRaise ? (
      <section className="rounded border border-gray-200 p-4">
        <h3 className="text-base font-semibold">{t("inventory.indent.raiseTitle")}</h3>
        <p className="mt-1 text-sm text-gray-600">{t("inventory.indent.raiseHint")}</p>

        <label className="mt-4 block text-sm">
          <span className="block text-gray-700">{t("inventory.indent.requestingDepartment")}</span>
          <select
            className="mt-1 w-full rounded border border-gray-300 p-2 sm:max-w-sm disabled:bg-gray-100"
            value={departmentId}
            disabled={isHodDeptLocked}
            onChange={(event) => setDepartmentId(event.target.value)}
          >
            {!isHodDeptLocked ? <option value="">{t("common.selectEllipsis")}</option> : null}
            {selectableDepartments.map((dept) => (
              <option key={dept.id} value={dept.id}>
                {localizeField(dept.name, dept.name_hi)}
              </option>
            ))}
          </select>
        </label>

        <div className="mt-4">
          <input
            className="w-full rounded border border-gray-300 p-2 text-sm sm:max-w-sm"
            placeholder={t("inventory.indent.searchMedicinesPlaceholder")}
            value={term}
            onFocus={() => setBrowsing(true)}
            onChange={(event) => setTerm(event.target.value)}
          />
          {searchError ? <p className="mt-1 text-xs text-danger">{searchError}</p> : null}
          {matches.length > 0 ? (
            <ul className="mt-1 max-h-40 max-w-sm overflow-auto rounded border border-gray-200 text-sm">
              {matches.map((match) => (
                <li key={match.item_id}>
                  <button
                    type="button"
                    className="w-full px-2 py-1 text-left hover:bg-gray-100"
                    onClick={() => {
                      setLines((current) =>
                        current.some((l) => l.item_id === match.item_id)
                          ? current
                          : [
                              ...current,
                              {
                                item_id: match.item_id,
                                item_name: match.name,
                                unit: match.form,
                                quantity_requested: "",
                              },
                            ],
                      );
                      setBrowsing(false);
                      setTerm("");
                      setMatches([]);
                    }}
                  >
                    <span className="block">{match.name}</span>
                    <span className="block text-xs text-gray-600">
                      {[
                        [match.generic_name, match.strength].filter(Boolean).join(" "),
                        t("inventory.indent.inStock", { qty: formatQuantity(match.total_available_quantity) }),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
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
                <span className="w-full sm:w-72">{line.item_name}</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  aria-label={t("inventory.indent.qtyFor", { item: line.item_name })}
                  placeholder={t("inventory.po.qtyPlaceholder")}
                  className="w-28 rounded border border-gray-300 p-1"
                  value={line.quantity_requested}
                  onChange={(event) =>
                    setLines((current) =>
                      current.map((l, i) =>
                        i === index ? { ...l, quantity_requested: event.target.value } : l,
                      ),
                    )
                  }
                />
                {line.unit ? <span className="w-20 text-xs text-gray-600">{line.unit}</span> : null}
                <button
                  type="button"
                  className="text-xs text-primary underline"
                  onClick={() =>
                    setLines((current) => current.filter((_, i) => i !== index))
                  }
                >
                  {t("common.remove")}
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {/* A disabled button with no reason is indistinguishable from a broken
            one. A tester reported "the Raise Indent button remained disabled"
            as a defect; the button was correct and the catalogue was empty, so
            the search returned nothing and no line could be added. Three
            correct behaviours composed into a dead end with no explanation.
            Saying which precondition is unmet costs one line and turns a bug
            report into a next step. */}
        {!departmentId || lines.length === 0 || hasInvalidQuantity ? (
          <p className="mt-5 text-sm text-muted-foreground">
            {!departmentId
              ? t("inventory.indent.chooseDepartment")
              : lines.length === 0
                ? t("inventory.indent.addLineHint")
                : t("inventory.indent.qtyRequiredError")}
          </p>
        ) : null}

        <button
          type="button"
          disabled={busy || !departmentId || lines.length === 0 || hasInvalidQuantity}
          onClick={() => void submit()}
          className="mt-3 rounded bg-primary px-4 py-2 text-sm text-white disabled:bg-gray-300"
        >
          {t("inventory.indent.raiseButton")}
        </button>
      </section>
      ) : null}

      <section>
        <h3 className="text-base font-semibold">
          {t("inventory.indent.listTitle")}
          {canDecide && pendingCount > 0
            ? ` · ${t("inventory.indent.awaitingDecision", { count: pendingCount })}`
            : ""}
        </h3>
        {visibleRows === null ? (
          <p className="mt-2 text-sm text-gray-600">{t("common.loading")}</p>
        ) : visibleRows.length === 0 ? (
          <p className="mt-2 text-sm text-gray-600">
            {isHod ? t("inventory.indent.emptyHod") : t("inventory.indent.empty")}
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {paged.visible.map((row) => (
              <li key={row.id} className="rounded border border-gray-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">
                      {(() => {
                        const dept = departmentById.get(row.department_id);
                        return dept
                          ? localizeField(dept.name, dept.name_hi)
                          : localizeField(row.department_name, row.department_name_hi);
                      })()}
                    </span>
                    <span className="text-gray-600">
                      {" "}
                      ·{" "}
                      {row.line_count === 1
                        ? t("inventory.indent.lineCount", { count: row.line_count })
                        : t("inventory.indent.lineCountPlural", { count: row.line_count })}
                    </span>
                    {row.approved_by_name ? (
                      <span className="text-gray-600">
                        {" "}
                        · {t(row.status === "rejected" ? "inventory.indent.rejectedBy" : "inventory.indent.approvedBy", { name: row.approved_by_name })}
                      </span>
                    ) : null}
                  </div>
                  <span
                    className={`rounded px-2 py-0.5 text-xs ${STATUS_CLASS[row.status] ?? STATUS_CLASS.requested}`}
                  >
                    {t(INDENT_STATUS[row.status] ?? "inventory.indent.status.requested")}
                  </span>
                </div>

                {row.status === "rejected" ? (
                  <p className="mt-1.5 break-words text-sm text-red-800">
                    {row.decision_reason
                      ? t("inventory.indent.refusalReason", { reason: row.decision_reason })
                      : t("inventory.indent.noRefusalReason")}
                  </p>
                ) : null}

                {row.items && row.items.length > 0 ? (
                  <ul className="mt-1.5 space-y-0.5 text-xs text-gray-700">
                    {row.items.map((item) => (
                      <li key={item.id}>
                        {item.item_name} — {formatQuantity(item.quantity_requested)}
                      </li>
                    ))}
                  </ul>
                ) : null}

                <p className="mt-1 text-xs text-gray-600">
                  {row.created_by_name
                    ? t("inventory.indent.raisedByOn", {
                        name: row.created_by_name,
                        date: formatDateTime(row.created_at, undefined, locale),
                      })
                    : t("inventory.indent.raisedOn", { date: formatDateTime(row.created_at, undefined, locale) })}
                </p>
                {row.status === "requested" ? (
                  canDecide && row.created_by && meId && row.created_by === meId ? (
                    // Maker-checker: the server refuses a requester's own decision.
                    <p className="mt-2 text-xs text-gray-600">
                      {t(roles.includes("admin") ? "inventory.indent.ownIndentAdmin" : "inventory.indent.ownIndent")}
                    </p>
                  ) : canDecide ? (
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void act(
                            () => decideIndent(row.id, { approve: true, reason: null }),
                            t("inventory.err.approveIndent"),
                            t("inventory.indent.approvedToast"),
                          )
                        }
                        className="rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                      >
                        {t("common.approve")}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setRefusal("");
                          setRefusing(row);
                        }}
                        className="rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
                      >
                        {t("common.reject")}
                      </button>
                    </div>
                  ) : (
                    <p className="mt-2 text-xs text-gray-600">{t("inventory.indent.waitingHod")}</p>
                  )
                ) : null}
                {row.status === "requested" && meId && row.created_by === meId ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setCancelling(row)}
                    className="mt-2 rounded border border-gray-300 px-3 py-1 text-xs disabled:opacity-50"
                  >
                    {t("inventory.indent.cancel")}
                  </button>
                ) : null}

                {row.status === "approved" && canIssue && meId && row.approved_by === meId ? (
                  <p className="mt-2 text-xs text-gray-600">{t("inventory.indent.approverCannotIssue")}</p>
                ) : row.status === "approved" && canIssue ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => issueIndent(row.id).then(() => onStockChange?.()),
                        t("inventory.err.issueIndent"),
                        t("inventory.indent.issuedToast"),
                      )
                    }
                    className="mt-2 rounded bg-primary px-3 py-1 text-xs text-white disabled:bg-gray-300"
                  >
                    {t("inventory.indent.issueStock")}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {visibleRows && visibleRows.length > 10 ? <div className="mt-3"><TablePager {...paged.pager} /></div> : null}
      </section>

      <Modal
        open={refusing !== null}
        onClose={() => setRefusing(null)}
        title={t("inventory.indent.refuseTitle")}
        size="sm"
        loading={busy}
        disableClose={busy}
        keepOnOutsideClick
        actions={
          <>
            <button type="button" className="rounded border border-gray-300 px-3 py-1.5 text-sm" onClick={() => setRefusing(null)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              disabled={!refusal.trim()}
              className="rounded bg-red-700 px-3 py-1.5 text-sm text-white disabled:bg-gray-300"
              onClick={() => {
                if (!refusing) return;
                void act(
                  () => decideIndent(refusing.id, { approve: false, reason: refusal.trim() }),
                  t("inventory.err.rejectIndent"),
                  t("inventory.indent.rejectedToast"),
                );
              }}
            >
              {t("inventory.indent.refuseButton")}
            </button>
          </>
        }
      >
        <label className="block text-sm" htmlFor="indent-refusal">
          <span className="block text-gray-700">{t("inventory.indent.refuseWhy")}</span>
          <textarea
            id="indent-refusal"
            name="indent_refusal"
            required
            rows={3}
            maxLength={500}
            value={refusal}
            onChange={(event) => setRefusal(event.target.value)}
            className="mt-1 w-full rounded border border-gray-300 p-2"
          />
        </label>
        <p className="mt-1 text-xs text-gray-600">{t("inventory.indent.refuseHint")}</p>
      </Modal>

      <Modal
        open={cancelling !== null}
        onClose={() => setCancelling(null)}
        title={t("inventory.indent.cancelTitle")}
        size="sm"
        loading={busy}
        disableClose={busy}
        actions={
          <>
            <button type="button" className="rounded border border-gray-300 px-3 py-1.5 text-sm" onClick={() => setCancelling(null)}>
              {t("inventory.indent.keep")}
            </button>
            <button
              type="button"
              className="rounded bg-red-700 px-3 py-1.5 text-sm text-white"
              onClick={() => {
                if (!cancelling) return;
                void act(
                  () => cancelIndent(cancelling.id),
                  t("inventory.indent.cancelFailed"),
                  t("inventory.indent.cancelledToast"),
                );
              }}
            >
              {t("inventory.indent.cancel")}
            </button>
          </>
        }
      >
        <p className="text-sm">{t("inventory.indent.cancelHint")}</p>
      </Modal>
    </div>
  );
}
