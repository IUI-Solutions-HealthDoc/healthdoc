"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";

import {
  approveThidPromotion,
  listIdentityCases,
  requestThidPromotion,
  unmergeThidPromotion,
  type IdentityCase,
  type IdentityCases,
} from "@/features/emergency/api";
import { PageHeading } from "@/components/common/PageHeading";
import { Modal } from "@/components/ui/Modal";
import { ApiError, formatDateTime } from "@/lib/api";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { formatAge } from "@/lib/format-age";
import { sexLabel } from "@/lib/sex-label";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";

type Tab = "request" | "approve" | "unmerge";

const ERRORS: Record<string, MessageKey> = {
  self_approval_not_allowed: "supervisor.merge.ownRequest",
  self_unmerge_not_allowed: "supervisor.merge.ownApproval",
  patient_not_thid: "supervisor.msg.thisPatientIsNotOnThe",
  promotion_already_pending: "supervisor.msg.aPromotionIsAlreadyPendingFor",
  patient_not_found: "supervisor.msg.noThidPatientWithThatId",
  merge_log_not_found: "supervisor.msg.noIdentityMergeWithThatId",
  not_pending: "supervisor.msg.thisIdentityMergeIsNoLonger",
  not_approved: "supervisor.msg.onlyAnApprovedIdentityMergeCan",
  patient_already_promoted: "supervisor.msg.thisPatientAlreadyHasAPermanent",
  patient_already_has_uhid: "supervisor.msg.thisPatientAlreadyHasAPermanent",
};

function errorMessage(reason: unknown): string {
  if (!(reason instanceof ApiError)) return translate("supervisor.msg.requestFailed");
  const key = ERRORS[apiErrorCode(reason.payload) ?? ""];
  return key ? translate(key) : reason.message;
}

const BUTTON = "rounded-md px-3 py-2 text-sm font-medium disabled:opacity-50";

/** Temporary emergency numbers (THID) and the permanent UHID that replaces them. */
export function IdentityMergeWorkspace() {
  const { t } = useLocale();
  const [tab, setTab] = useState<Tab>("request");
  const [cases, setCases] = useState<IdentityCases | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<IdentityCase | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(async (): Promise<IdentityCases | null> => {
    try {
      const next = await listIdentityCases();
      setCases(next);
      setLoadFailed(false);
      return next;
    } catch {
      setLoadFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function choose(row: IdentityCase) {
    setOpen(row);
    setReason("");
    setError(null);
    setDone(null);
  }

  async function onConfirm(event: FormEvent) {
    event.preventDefault();
    if (!open || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (tab === "request") {
        await requestThidPromotion(open.patient_id, reason);
        await load();
        setDone(t("supervisor.merge.requested", { name: open.full_name }));
      } else if (tab === "approve" && open.promotion) {
        const id = open.promotion.id;
        await approveThidPromotion(id);
        // The number is given out by the server; read it back to show it.
        const row = (await load())?.approved.find((item) => item.promotion?.id === id);
        setDone(row?.uhid
          ? t("supervisor.merge.approvedWithUhid", { name: open.full_name, uhid: row.uhid })
          : t("supervisor.merge.approvedDone", { name: open.full_name }));
      } else if (open.promotion) {
        await unmergeThidPromotion(open.promotion.id, reason.trim());
        await load();
        setDone(t("supervisor.merge.unmergeDone", { name: open.full_name }));
      }
      setOpen(null);
    } catch (caught) {
      setError(errorMessage(caught));
      // Another supervisor may have decided it meanwhile.
      void load();
    } finally {
      setBusy(false);
    }
  }

  const tabs: { id: Tab; label: MessageKey; hint: MessageKey; empty: MessageKey; rows: IdentityCase[] }[] = [
    { id: "request", label: "supervisor.merge.step.request", hint: "supervisor.merge.requestHint", empty: "supervisor.merge.noneToRequest", rows: cases?.to_request ?? [] },
    { id: "approve", label: "supervisor.merge.step.approve", hint: "supervisor.merge.approveHint", empty: "supervisor.merge.nonePending", rows: cases?.pending ?? [] },
    { id: "unmerge", label: "supervisor.merge.step.unmerge", hint: "supervisor.merge.unmergeHint", empty: "supervisor.merge.noneApproved", rows: cases?.approved ?? [] },
  ];
  const current = tabs.find((item) => item.id === tab)!;
  const term = filter.trim().toLowerCase();
  const rows = current.rows.filter((row) =>
    !term || [row.full_name, row.thid, row.uhid].some((value) => value?.toLowerCase().includes(term)));

  const title = tab === "request"
    ? t("supervisor.merge.requestTitle")
    : tab === "approve" ? t("supervisor.merge.approveTitle") : t("supervisor.merge.unmergeTitle");
  const submit = tab === "request"
    ? t(busy ? "supervisor.merge.requesting" : "supervisor.merge.requestButton")
    : tab === "approve"
      ? t(busy ? "supervisor.merge.approving" : "supervisor.merge.approveButton")
      : t(busy ? "supervisor.merge.unmerging" : "supervisor.merge.unmergeButton");

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <PageHeading titleKey="supervisor.mergesTitle" titleClassName="text-3xl font-semibold" />

      <nav className="flex flex-wrap gap-2" aria-label={t("supervisor.ui.identityMergeSteps")}>
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={tab === item.id}
            className={`rounded-md px-3 py-2 text-sm font-medium ${
              tab === item.id ? "bg-primary text-primary-foreground" : "border border-border"
            }`}
            onClick={() => {
              setTab(item.id);
              setDone(null);
              setError(null);
            }}
          >
            {t(item.label)}{cases ? ` (${item.rows.length})` : ""}
          </button>
        ))}
      </nav>

      {done ? (
        <p role="status" className="rounded-md border border-success/40 bg-success-muted p-3 text-sm text-success">{done}</p>
      ) : null}

      <section className="surface-card space-y-4 p-6">
        <p className="text-sm text-muted-foreground">{t(current.hint)}</p>
        <label className="block max-w-sm space-y-1 text-sm">
          <span className="text-muted-foreground">{t("supervisor.merge.filter")}</span>
          <input
            type="search"
            autoComplete="off"
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>

        {loadFailed ? (
          <div role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
            {t("supervisor.merge.loadFailed")}{" "}
            <button type="button" className="underline" onClick={() => void load()}>{t("common.retry")}</button>
          </div>
        ) : cases === null ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t(term ? "supervisor.merge.noMatch" : current.empty)}</p>
        ) : (
          <ul className="divide-y divide-border">
            {rows.map((row) => (
              <CaseRow key={row.promotion?.id ?? row.patient_id} row={row} tab={tab} onChoose={() => choose(row)} />
            ))}
          </ul>
        )}
      </section>

      <Modal
        open={open !== null}
        onClose={() => setOpen(null)}
        title={title}
        disableClose={busy}
        keepOnOutsideClick
      >
        {open ? (
          <form onSubmit={onConfirm} className="space-y-4 text-sm">
            <p className="font-medium">
              {open.full_name} · <span className="font-mono">{tab === "unmerge" ? open.uhid : open.thid}</span>
            </p>
            <p className="text-muted-foreground">
              {t(tab === "request"
                ? "supervisor.merge.requestExplain"
                : tab === "approve" ? "supervisor.merge.approveExplain" : "supervisor.merge.unmergeExplain")}
            </p>
            {tab === "approve" ? null : (
              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  {t(tab === "request" ? "supervisor.merge.reasonOptional" : "supervisor.merge.unmergeReason")}
                </span>
                <input
                  className="w-full rounded-md border border-border px-3 py-2"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  required={tab === "unmerge"}
                />
              </label>
            )}
            {error ? <p role="alert" className="rounded-md bg-danger-muted p-3 text-danger">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => setOpen(null)} className={`${BUTTON} border border-border`}>
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || (tab === "unmerge" && !reason.trim())}
                className={`${BUTTON} ${tab === "unmerge" ? "bg-danger text-white" : "bg-primary text-primary-foreground"}`}
              >
                {submit}
              </button>
            </div>
          </form>
        ) : null}
      </Modal>
    </div>
  );
}

function CaseRow({ row, tab, onChoose }: { row: IdentityCase; tab: Tab; onChoose: () => void }) {
  const { t } = useLocale();
  const log = row.promotion;
  let action: ReactNode;
  if (tab === "request") {
    action = <button type="button" onClick={onChoose} className={`${BUTTON} border border-border`}>{t("supervisor.merge.requestButton")}</button>;
  } else if (tab === "approve") {
    action = log?.can_approve
      ? <button type="button" onClick={onChoose} className={`${BUTTON} bg-primary text-primary-foreground`}>{t("supervisor.merge.approveRow")}</button>
      : <span className="max-w-xs text-xs text-muted-foreground">{t("supervisor.merge.ownRequest")}</span>;
  } else {
    action = log?.can_unmerge
      ? <button type="button" onClick={onChoose} className={`${BUTTON} border border-danger text-danger`}>{t("supervisor.merge.unmergeRow")}</button>
      : <span className="max-w-xs text-xs text-muted-foreground">{t("supervisor.merge.ownApproval")}</span>;
  }
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
      <div className="min-w-0">
        <p className="font-medium">{row.full_name}</p>
        <p className="text-xs text-muted-foreground">
          <span className="font-mono">{[row.uhid, row.thid].filter(Boolean).join(" · ")}</span>
          {" · "}{formatAge(row.age_years)} · {sexLabel(t, row.sex)}
        </p>
        <p className="text-xs text-muted-foreground">
          {log
            ? tab === "approve"
              ? t("supervisor.merge.requestedBy", { name: log.requested_by_name ?? "—", at: formatDateTime(log.requested_at) })
              : t("supervisor.merge.approvedBy", { name: log.approved_by_name ?? "—", at: log.approved_at ? formatDateTime(log.approved_at) : "—" })
            : t("supervisor.merge.registeredAt", { at: formatDateTime(row.registered_at) })}
          {log?.reason ? ` · ${log.reason}` : ""}
        </p>
      </div>
      {action}
    </li>
  );
}
