"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import QRCode from "react-qr-code";
import { Modal } from "@/components/ui/Modal";
import { formatDateTime, newIdempotencyKey } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { StartVisit } from "./StartVisit";
import { useDeskCounter } from "./useDeskCounter";
import {
  listScanShareTickets, getScanShareTicket, checkInScanShareTicket,
  type ScanShareTicketItem,
} from "./api";

export interface ScanShareDeskModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/** Closing unmounts the desk, discarding identity and in-flight response handlers. */
export function ScanShareDeskModal({ isOpen, onClose }: ScanShareDeskModalProps) {
  return isOpen ? <ReceptionTicketDesk onClose={onClose} /> : null;
}

function ReceptionTicketDesk({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const [tickets, setTickets] = useState<ScanShareTicketItem[]>([]);
  const [selected, setSelected] = useState<ScanShareTicketItem | null>(null);
  const [filter, setFilter] = useState("active");
  const [query, setQuery] = useState("");
  const { counters, counter: deskCounter } = useDeskCounter();
  const [picked, setCounter] = useState<string | null>(null);
  const counter = picked ?? deskCounter ?? "";
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mounted = useRef(false);
  const reads = useRef(0);
  const selection = useRef(0);
  const writing = useRef(false);
  // Kept while the ticket and counter are unchanged, so retrying after a lost
  // response repeats the same request rather than issuing a new one.
  const checkInAttempt = useRef<{ ticketId: string; counter: string | null; key: string } | null>(null);

  useEffect(() => {
    mounted.current = true;
    const readSequence = reads;
    const selectionSequence = selection;
    return () => { mounted.current = false; readSequence.current++; selectionSequence.current++; };
  }, []);

  const load = useCallback(async () => {
    const request = ++reads.current;
    setLoading(true);
    setError("");
    try {
      const items = await listScanShareTickets(filter);
      if (mounted.current && reads.current === request) setTickets(items);
    } catch (err) {
      if (mounted.current && reads.current === request) {
        setTickets([]);
        setError(err instanceof Error ? err.message : t("receptionist.scanShare.errLoad"));
      }
    } finally {
      if (mounted.current && reads.current === request) setLoading(false);
    }
  }, [filter, t]);

  useEffect(() => { void load(); }, [load]);

  function choose(ticket: ScanShareTicketItem | null) {
    selection.current++;
    setSelected(ticket?.status === "active" && Date.parse(ticket.expires_at) <= Date.now()
      ? { ...ticket, status: "expired" } : ticket);
    setCounter(null);
    setError("");
    setNotice("");
  }

  async function lookup(event: React.FormEvent) {
    event.preventDefault();
    if (!query.trim() || writing.current) return;
    choose(null);
    const request = selection.current;
    try {
      const ticket = await getScanShareTicket(query.trim());
      if (mounted.current && request === selection.current) choose(ticket);
    } catch (err) {
      if (mounted.current && request === selection.current)
        setError(err instanceof Error ? err.message : t("receptionist.scanShare.errLookup"));
    }
  }

  async function checkIn(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || (counters.length > 0 && !counter) || writing.current) return;
    const ticketId = selected.id;
    const request = selection.current;
    const actualCounter = counters.length > 0 ? counter : null;
    writing.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    const attempt = checkInAttempt.current;
    if (!attempt || attempt.ticketId !== ticketId || attempt.counter !== actualCounter) {
      checkInAttempt.current = { ticketId, counter: actualCounter, key: newIdempotencyKey() };
    }
    let accepted = false;
    try {
      const result = await checkInScanShareTicket(ticketId, actualCounter, checkInAttempt.current!.key);
      if (result.ticket_id !== ticketId) throw new Error(t("receptionist.scanShare.errWrongTicket"));
      accepted = true;
      const refreshed = await getScanShareTicket(ticketId);
      if (refreshed.id !== ticketId || refreshed.status !== "checked_in")
        throw new Error(t("receptionist.scanShare.errConfirm"));
      if (!mounted.current || request !== selection.current) return;
      setSelected(refreshed);
      setTickets((rows) => rows.map((row) => row.id === ticketId ? refreshed : row));
      setNotice(t("receptionist.scanShare.noticeSaved"));
    } catch (err) {
      if (mounted.current && request === selection.current)
        setError(accepted
          ? t("receptionist.scanShare.errReadBack")
          : err instanceof Error ? err.message : t("receptionist.scanShare.errRetry"));
    } finally {
      writing.current = false;
      if (mounted.current && request === selection.current) setSaving(false);
    }
  }

  const profileText = (key: string) => {
    const value = selected?.profile_data[key];
    return typeof value === "string" && value.trim() ? value : t("receptionist.scanShare.notProvided");
  };
  const expired = selected?.status === "expired";
  const STATUS_KEYS = {
    active: "receptionist.scanShare.statusActive",
    checked_in: "receptionist.scanShare.statusCheckedIn",
    expired: "receptionist.scanShare.statusExpired",
  } as const;
  // An emergency patient has a THID until their identity is confirmed.
  const patientNumber = (ticket: ScanShareTicketItem) => ticket.patient_uhid ?? ticket.patient_thid;
  const fact = (label: string, value: string) => (
    <div className="grid grid-cols-[9rem_1fr] gap-3 py-1.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words font-medium">{value}</dd>
    </div>
  );

  function printSlip() {
    if (selected?.status !== "checked_in") return;
    document.body.classList.add("printing-scan-share");
    try { window.print(); }
    finally { document.body.classList.remove("printing-scan-share"); }
  }

  return <>
    <Modal open onClose={onClose} disableClose={saving} title={t("receptionist.scanShare.title")} size="lg">
      <p className="mb-4 text-sm text-muted-foreground">
        {t("receptionist.scanShare.intro")}
      </p>
      {error && <p role="alert" className="mb-3 text-sm text-red-700">{error}</p>}
      {notice && <p role="status" className="mb-3 text-sm text-green-700">{notice}</p>}
      <div className="grid gap-6 md:grid-cols-2">
        <section className="space-y-3" aria-label={t("receptionist.scanShare.ticketsAria")}>
          <label className="block text-sm">{t("receptionist.scanShare.ticketStatus")}
            <select value={filter} disabled={saving} onChange={(e) => {
              choose(null); reads.current++; setTickets([]); setFilter(e.target.value);
            }} name="ticket_status" className="ml-2 h-10 rounded-md border border-border bg-card px-2">
              <option value="active">{t("receptionist.scanShare.statusActive")}</option>
              <option value="checked_in">{t("receptionist.scanShare.statusCheckedIn")}</option>
              <option value="expired">{t("receptionist.scanShare.statusExpired")}</option>
              <option value="all">{t("receptionist.scanShare.statusAll")}</option>
            </select>
          </label>
          <form onSubmit={lookup} className="flex gap-2">
            <label className="flex-1 text-sm">{t("receptionist.scanShare.tokenOrQr")}
              <input name="ticket_reference" autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)}
                disabled={saving} className="mt-1 h-10 w-full rounded-md border border-border px-3" />
            </label>
            <button disabled={saving || !query.trim()} className="h-10 self-end rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50">{t("receptionist.scanShare.lookUp")}</button>
          </form>
          <button type="button" onClick={() => void load()} disabled={saving || loading}
            className="rounded border px-3 py-2 text-sm">{t("receptionist.scanShare.refreshTickets")}</button>
          <p className="text-xs text-muted-foreground">{t("receptionist.scanShare.latestHint")}</p>
          {loading ? <p role="status">{t("receptionist.scanShare.loading")}</p> : tickets.length === 0
            ? <p>{t("receptionist.scanShare.empty")}</p>
            : <ul className="max-h-96 space-y-2 overflow-auto">
              {tickets.map((ticket) => <li key={ticket.id}>
                <button type="button" disabled={saving} onClick={() => choose(ticket)}
                  aria-pressed={selected?.id === ticket.id}
                  className="w-full rounded-md border border-border p-3 text-left hover:bg-muted disabled:opacity-50 aria-pressed:border-primary aria-pressed:bg-primary/5">
                  <strong>{ticket.token_number}</strong> · {ticket.patient_name ?? t("receptionist.scanShare.unboundProfile")}
                  <span className="block text-xs">{patientNumber(ticket) ?? t("receptionist.scanShare.noLocalBinding")} · {t(STATUS_KEYS[ticket.status])}</span>
                  <span className="block text-xs text-muted-foreground">{formatDateTime(ticket.created_at)}</span>
                </button>
              </li>)}
            </ul>}
        </section>
        <section aria-label={t("receptionist.scanShare.selectedAria")} className="space-y-4">
          {selected ? <>
            <h3 className="text-lg font-semibold">{selected.patient_name ?? profileText("full_name")}</h3>
            <dl className="divide-y divide-border/60 text-sm">
              {fact(t("field.uhidThid"), patientNumber(selected) ?? t("receptionist.scanShare.notBound"))}
              {fact(t("receptionist.scanShare.receptionToken"), `${selected.token_number} · ${t(STATUS_KEYS[selected.status])}`)}
              {fact(t("receptionist.scanShare.qrCounter"), profileText("context"))}
              {fact(t("receptionist.scanShare.genderDob"), `${profileText("gender")} · ${profileText("birth_date")}`)}
              {fact(t("receptionist.scanShare.abhaAddress"), selected.abha_address)}
              {fact(t("receptionist.scanShare.expires"), formatDateTime(selected.expires_at))}
            </dl>
            {selected.status === "active" && !expired && <form onSubmit={checkIn} className="space-y-3">
              {counters.length > 0 ? <label className="block text-sm">{t("receptionist.scanShare.counterLabel")}
                <select name="counter" required value={counter} disabled={saving}
                  onChange={(e) => setCounter(e.target.value)} className="mt-1 h-10 w-full rounded-md border border-border bg-card px-3">
                  <option value="">{t("counter.choose")}</option>
                  {counters.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </label> : null}
              <button disabled={saving || (counters.length > 0 && !counter)} className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {saving ? t("receptionist.scanShare.confirming") : t("receptionist.scanShare.checkIn")}
              </button>
            </form>}
            {expired && <p role="status">{t("receptionist.scanShare.expiredHint")}</p>}
            {selected.status === "checked_in" && <>
              <p>{selected.counter ? `${t("receptionist.scanShare.counterLine", { counter: selected.counter })} · ` : ""}{selected.checked_in_at
                ? formatDateTime(selected.checked_in_at) : t("receptionist.scanShare.historicalCheckIn")}</p>
              <button type="button" onClick={printSlip} className="rounded border px-3 py-2">{t("receptionist.scanShare.printSlip")}</button>
              {selected.patient_id && selected.patient_name && patientNumber(selected)
                ? <StartVisit key={selected.id} patient={{
                  id: selected.patient_id, full_name: selected.patient_name,
                  uhid: selected.patient_uhid, thid: selected.patient_thid,
                }} />
                : <p>{t("receptionist.scanShare.bindingRequired")}</p>}
            </>}
          </> : (
            <p className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              {t("receptionist.scanShare.selectFirst")}
            </p>
          )}
        </section>
      </div>
    </Modal>
    {selected?.status === "checked_in" && typeof document !== "undefined" && createPortal(
      <div id="scan-share-slip-print-root" className="thermal-slip hidden">
        <h2>{t("receptionist.scanShare.slipTitle")}</h2>
        <p>{selected.patient_name ?? t("receptionist.scanShare.slipPatient")} · {patientNumber(selected) ?? t("receptionist.scanShare.slipUhidMissing")}</p>
        <p>{selected.counter
          ? t("receptionist.scanShare.slipTokenCounter", { token: selected.token_number, counter: selected.counter })
          : t("receptionist.scanShare.slipToken", { token: selected.token_number })}</p>
        <p>{selected.checked_in_at ? formatDateTime(selected.checked_in_at) : t("receptionist.scanShare.slipCheckInMissing")}</p>
        <QRCode value={selected.id} size={80} />
        <p>{t("receptionist.scanShare.slipFooter")}</p>
      </div>, document.body,
    )}
  </>;
}
