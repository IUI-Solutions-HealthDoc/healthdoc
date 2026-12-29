"use client";

/**
 * Control room, Patient records tab: each visit at one facility with the
 * patient's name, arrival and consultation times, the doctor, diagnosis,
 * medicines and whether the pharmacy dispensed them, lab results and imaging
 * reports. Read only; the server records every view in the facility's audit log.
 *
 * Named records stay closed until the officer says why they are needed; the
 * server holds them open for an hour and refuses them after that, so the form
 * here only asks what the server will insist on.
 */
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { TablePager } from "@/components/tables/TablePager";
import { formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";
import { useRetryKey } from "@/lib/useRetryKey";
import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";
import { resultLine } from "@/features/lab/result-rows";

import { Loading, Stat, StatGrid, whole } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import { apiErrorCodeOf, formatDispenseStatus, formatMonitorError } from "../formatters";
import {
  RECORD_REASON_MIN,
  getPatientRecords,
  openRecordAccess,
  type PatientRecord,
  type PatientRecords,
} from "../recordsApi";

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_RECORD_DAYS = 31;

function istToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

/** True only for a real calendar YYYY-MM-DD date with a sane 4-digit year (prevents 0002/0020/0202 keystroke storms). */
function isCompleteValidDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function dayDiff(fromIso: string, toIso: string): number {
  const [y1, m1, d1] = fromIso.split("-").map(Number);
  const [y2, m2, d2] = toIso.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

function clockTime(iso: string, locale: "en" | "hi"): string {
  return new Date(iso).toLocaleTimeString(locale === "hi" ? "hi-IN" : "en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
  });
}

function visitTime(iso: string | null, multiDay: boolean, locale: "en" | "hi"): string {
  if (!iso) return "—";
  if (multiDay) return formatDateTime(iso, "Asia/Kolkata", locale);
  return clockTime(iso, locale);
}

function formatVisitType(vtype: string, t: ReturnType<typeof useLocale>["t"]): string {
  switch (vtype.toLowerCase()) {
    case "opd":
      return t("doctorView.opd");
    case "ipd":
      return t("doctorView.ipd");
    case "emergency":
      return t("monitor.rec.visitTypeEmergency");
    case "day_care":
      return t("monitor.rec.visitTypeDayCare");
    case "teleconsult":
      return t("monitor.rec.visitTypeTeleconsult");
    case "direct_service":
      return t("monitor.rec.visitTypeDirect");
    default:
      return vtype.replaceAll("_", " ");
  }
}

const DISPENSE_TONE: Record<string, string> = {
  dispensed: "bg-emerald-100 text-emerald-800",
  partially_dispensed: "bg-amber-100 text-amber-900",
  not_dispensed: "bg-muted text-muted-foreground",
};

function Record({ r, multiDay }: { r: PatientRecord; multiDay: boolean }) {
  const { locale, localizeField, t } = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <article className="rounded-lg border border-border p-3 text-sm">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
        className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left">
        <span>
          <span className="text-base font-semibold">{r.patient_name}</span>
          {r.patient_uhid ? <span className="ml-2 font-mono text-xs text-muted-foreground">{r.patient_uhid}</span> : null}
          <span className="ml-2 text-xs text-muted-foreground">
            {[
              r.patient_age_years != null ? t("monitor.unitYears", { n: r.patient_age_years }) : null,
              r.patient_sex ? sexLabel(t, r.patient_sex) : null,
            ].filter(Boolean).join(" · ")}
          </span>
          <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{formatVisitType(r.visit_type, t)}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {t("monitor.rec.arrived")} {visitTime(r.arrived_at, multiDay, locale)} · {t("monitor.rec.seen")} {visitTime(r.seen_at, multiDay, locale)}
          {r.wait_minutes != null ? ` · ${t("monitor.rec.waited", { n: Math.round(r.wait_minutes) })}` : ""}
          {" · "}{r.doctors.join(", ") || t("monitor.rec.notSeen")}
        </span>
      </button>
      <p className="mt-1 text-xs text-muted-foreground">
        {r.diagnoses.join("; ") || r.chief_complaint || "—"}
        {" · "}{t("monitor.rec.counts", { m: r.medicines.length, l: r.lab_tests.length, i: r.imaging.length })}
      </p>
      {open ? (
        <div className="mt-3 grid gap-3 lg:grid-cols-3">
          <section>
            <h4 className="text-xs font-semibold uppercase text-muted-foreground">{t("monitor.rec.visit")}</h4>
            <p>{[r.visit_number, r.department ? localizeField(r.department, r.department_hi) : "—"].filter(Boolean).join(" · ")}</p>
            <p>{t("monitor.rec.arrived")}: {formatDateTime(r.arrived_at, "Asia/Kolkata", locale)}</p>
            <p>{t("monitor.rec.seen")}: {r.seen_at ? formatDateTime(r.seen_at, "Asia/Kolkata", locale) : "—"}</p>
            {r.consultation_minutes != null ? <p>{t("monitor.rec.consult", { n: Math.round(r.consultation_minutes) })}</p> : null}
            {r.chief_complaint ? <p>{t("doctorView.complaint")}: {r.chief_complaint}</p> : null}
            {r.admission ? (
              <p>{t("monitor.rec.admitted")}: {r.admission.ward} · {r.admission.bed} ({r.admission.status})</p>
            ) : null}
          </section>
          <section>
            <h4 className="text-xs font-semibold uppercase text-muted-foreground">{t("monitor.rec.medicines")}</h4>
            {r.medicines.length === 0 ? <p className="text-muted-foreground">{t("doctorView.nothingPrescribed")}</p> : (
              <ul className="space-y-1">
                {r.medicines.map((m, i) => (
                  <li key={i}>
                    {m.medicine}
                    <span className="text-xs text-muted-foreground">
                      {[m.dosage, m.frequency, m.duration_days ? t("doctorView.days", { count: m.duration_days }) : null].filter(Boolean).map((v) => ` · ${v}`).join("")}
                    </span>
                    <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${DISPENSE_TONE[m.dispense_status] ?? "bg-sky-100 text-sky-900"}`}>
                      {formatDispenseStatus(m.dispense_status, t)}{m.quantity_dispensed ? ` (${m.quantity_dispensed})` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4 className="text-xs font-semibold uppercase text-muted-foreground">{t("monitor.rec.diagnostics")}</h4>
            {r.lab_tests.length + r.imaging.length === 0 ? <p className="text-muted-foreground">—</p> : null}
            <ul className="space-y-2">
              {r.lab_tests.map((l, i) => (
                <li key={`l${i}`}>
                  <span className="font-medium">{l.test}</span>
                  <span className="ml-1 text-xs capitalize text-muted-foreground">({l.status.replaceAll("_", " ")})</span>
                  <OutsourcedBadge processing={l.processing} partner={l.partner_lab} />
                  {l.result ? (
                    <div className="text-xs text-muted-foreground">
                      {resultLine(l.result)}
                    </div>
                  ) : null}
                </li>
              ))}
              {r.imaging.map((x, i) => (
                <li key={`x${i}`}>
                  <span className="font-medium">{x.study}</span>
                  <span className="ml-1 text-xs capitalize text-muted-foreground">({x.status.replaceAll("_", " ")})</span>
                  <OutsourcedBadge processing={x.processing} partner={x.partner_lab} />
                  {x.impression ? <div className="text-xs"><span className="text-muted-foreground">{t("monitor.rec.impression")}:</span> {x.impression}</div> : null}
                  {x.findings ? <div className="text-xs text-muted-foreground">{x.findings}</div> : null}
                </li>
              ))}
            </ul>
          </section>
        </div>
      ) : null}
    </article>
  );
}

/** The reason step in front of named records. */
function AccessGate({ facilityId, facility, onOpened }: { facilityId: string; facility: string; onOpened: () => void }) {
  const { t } = useLocale();
  const retryKey = useRetryKey();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = reason.trim();
    if (text.length < RECORD_REASON_MIN) {
      setError(t("monitor.rec.gateTooShort"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await openRecordAccess(facilityId, text, retryKey.keyFor([facilityId, text]));
      retryKey.saved();
      onOpened();
    } catch (failure) {
      setError(formatMonitorError(failure, t("monitor.rec.gateError"), t));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="max-w-xl space-y-3 rounded-lg border border-border bg-card p-4" noValidate>
      <h2 className="text-lg font-semibold">{t("monitor.rec.gateTitle", { hospital: facility })}</h2>
      <p className="text-sm text-muted-foreground">{t("monitor.rec.gateIntro")}</p>
      <div>
        <label htmlFor="monitor-records-reason" className="block text-sm font-medium">
          {t("monitor.rec.gateReason")}
        </label>
        <textarea
          id="monitor-records-reason"
          name="reason"
          rows={3}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder={t("monitor.rec.gatePlaceholder")}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "monitor-records-reason-error" : undefined}
          className="mt-1 w-full rounded-md border border-border px-3 py-2 text-sm"
        />
        {error ? (
          <p id="monitor-records-reason-error" className="mt-1 text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <button
        type="submit"
        disabled={busy}
        className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
      >
        {t("monitor.rec.gateOpen")}
      </button>
    </form>
  );
}

export function RecordsTab() {
  const { locale, t } = useLocale();
  const {
    board, district, facilityId: sharedFacilityId, setFacilityId: setSharedFacilityId, refreshKey, facilityName,
  } = useControlRoom();
  const searchParams = useSearchParams();
  const queryFacilityId = searchParams?.get("facility_id") ?? "";

  const availableFacilities = useMemo(
    () => (board.data?.facilities ?? []).map((f) => ({ id: f.facility_id, name: facilityName(f.facility_id, f.name) })),
    [board.data, facilityName],
  );

  const [selectedFacilityId, setSelectedFacilityId] = useState("");
  const [typedFrom, setTypedFrom] = useState(istToday);
  const [typedTo, setTypedTo] = useState(istToday);
  const [dateFrom, setDateFrom] = useState(istToday);
  const [dateTo, setDateTo] = useState(istToday);
  // The chosen doctor is kept by name too, so the list still shows who is chosen
  // while it reloads or when that doctor saw nobody in the new dates.
  const [doctor, setDoctor] = useState<{ id: string; name: string } | null>(null);
  const [doctors, setDoctors] = useState<{ id: string; name: string }[]>([]);
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<PatientRecords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsReason, setNeedsReason] = useState(false);
  const [openedCount, setOpenedCount] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [pageAt, setPageAt] = useState({ filter: "", page: 0 });

  // Sync facility selection with URL ?facility_id=, shared header facilityId, District filter, and available facilities in scope.
  const effectiveFacilityId = useMemo(() => {
    if (availableFacilities.length === 0) return "";
    if (selectedFacilityId && availableFacilities.some((f) => f.id === selectedFacilityId)) {
      return selectedFacilityId;
    }
    if (queryFacilityId && availableFacilities.some((f) => f.id === queryFacilityId)) {
      return queryFacilityId;
    }
    if (sharedFacilityId && availableFacilities.some((f) => f.id === sharedFacilityId)) {
      return sharedFacilityId;
    }
    return availableFacilities[0].id;
  }, [availableFacilities, selectedFacilityId, queryFacilityId, sharedFacilityId]);

  useEffect(() => {
    if (effectiveFacilityId && effectiveFacilityId !== selectedFacilityId) {
      setSelectedFacilityId(effectiveFacilityId);
      setDoctor(null);
    }
  }, [effectiveFacilityId, selectedFacilityId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(typed.trim()), 400);
    return () => window.clearTimeout(timer);
  }, [typed]);

  // Debounce and validate date inputs so typing partial years (0002, 0020, 0202) never fires 422 storms.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (isCompleteValidDate(typedFrom)) setDateFrom(typedFrom);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [typedFrom]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (isCompleteValidDate(typedTo)) setDateTo(typedTo);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [typedTo]);

  const todayStr = istToday();
  const rangeError = useMemo(() => {
    if (!isCompleteValidDate(dateFrom) || !isCompleteValidDate(dateTo)) return null;
    if (dateFrom > dateTo) return t("monitor.err.badRangeOrder");
    if (dateTo > todayStr || dateFrom > todayStr) return t("monitor.err.badRangeFuture");
    if (dayDiff(dateFrom, dateTo) >= MAX_RECORD_DAYS) return t("monitor.err.rangeTooLong");
    return null;
  }, [dateFrom, dateTo, todayStr, t]);

  // A changed filter goes back to its first page; its key says which filter the page belongs to.
  const filter = [effectiveFacilityId, district ?? "", dateFrom, dateTo, doctor?.id ?? "", q].join("|");
  const page = pageAt.filter === filter ? pageAt.page : 0;

  // Another filter starts from nothing; the next page and a refresh keep the list on screen until they arrive.
  useEffect(() => {
    setData(null);
    setError(null);
  }, [filter]);

  useEffect(() => {
    setDoctors([]);
    setNeedsReason(false);
  }, [effectiveFacilityId]);

  useEffect(() => {
    if (!effectiveFacilityId) return;
    if (rangeError) {
      setData(null);
      setError(rangeError);
      return;
    }
    let current = true;
    setError(null);
    getPatientRecords({
      facilityId: effectiveFacilityId,
      district,
      dateFrom,
      dateTo,
      doctorId: doctor?.id,
      q: q || undefined,
      page: page + 1,
      pageSize,
    })
      .then((out) => {
        if (!current) return;
        setData(out);
        setDoctors(out.doctors);
        setNeedsReason(false);
      })
      .catch((failure) => {
        if (!current) return;
        if (apiErrorCodeOf(failure) === "record_access_reason_required") {
          setData(null);
          setNeedsReason(true);
          return;
        }
        setError(formatMonitorError(failure, t("monitor.rec.errLoad"), t));
      });
    return () => {
      current = false;
    };
  }, [effectiveFacilityId, district, dateFrom, dateTo, doctor?.id, q, page, pageSize, rangeError, refreshKey, openedCount, t]);

  // The names leave the screen when the hour is over, not when the officer next clicks.
  const expiresAt = data?.access_expires_at ?? null;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(() => {
      setData(null);
      setNeedsReason(true);
    }, Math.max(0, new Date(expiresAt).getTime() - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  const s = data?.summary;
  const multiDay = dateFrom !== dateTo;
  const visitBreakdownParts = s
    ? [
        `${t("doctorView.opd")} ${s.opd}`,
        `${t("doctorView.ipd")} ${s.ipd}`,
        ...(s.emergency ? [`${t("monitor.rec.visitTypeEmergency")} ${s.emergency}`] : []),
        ...(s.day_care ? [`${t("monitor.rec.visitTypeDayCare")} ${s.day_care}`] : []),
      ]
    : [];
  const facilityOptions = availableFacilities.length > 0 ? availableFacilities : (data?.facilities ?? []);
  const doctorOptions = doctor && !doctors.some((d) => d.id === doctor.id) ? [doctor, ...doctors] : doctors;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        {facilityOptions.length > 0 ? (
          <label htmlFor="monitor-records-facility" className="font-sans">
            <span className="block text-muted-foreground">{t("monitor.rec.facility")}</span>
            <select
              id="monitor-records-facility"
              name="facility_id"
              value={effectiveFacilityId}
              onChange={(e) => {
                setSelectedFacilityId(e.target.value);
                setSharedFacilityId(e.target.value || null);
                setDoctor(null);
              }}
              className="mt-1 h-9 w-64 rounded-md border border-border bg-card pl-2.5 pr-9"
            >
              {facilityOptions.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label htmlFor="monitor-records-from">
          <span className="block text-muted-foreground">{t("diagnostics.from")}</span>
          <input
            id="monitor-records-from"
            name="date_from"
            type="date"
            min="2020-01-01"
            max={typedTo && isCompleteValidDate(typedTo) && typedTo < todayStr ? typedTo : todayStr}
            value={typedFrom}
            onChange={(e) => setTypedFrom(e.target.value)}
            className="mt-1 h-9 w-40 rounded-md border border-border px-2"
          />
        </label>
        <label htmlFor="monitor-records-to">
          <span className="block text-muted-foreground">{t("diagnostics.to")}</span>
          <input
            id="monitor-records-to"
            name="date_to"
            type="date"
            min={isCompleteValidDate(typedFrom) ? typedFrom : "2020-01-01"}
            max={todayStr}
            value={typedTo}
            onChange={(e) => setTypedTo(e.target.value)}
            className="mt-1 h-9 w-40 rounded-md border border-border px-2"
          />
        </label>
        <label htmlFor="monitor-records-doctor">
          <span className="block text-muted-foreground">{t("diagnostics.doctor")}</span>
          <select
            id="monitor-records-doctor"
            name="doctor_user_id"
            value={doctor?.id ?? ""}
            onChange={(e) => setDoctor(doctorOptions.find((d) => d.id === e.target.value) ?? null)}
            className="mt-1 h-9 w-52 rounded-md border border-border bg-card pl-2.5 pr-9"
          >
            <option value="">{t("diagnostics.all")}</option>
            {doctorOptions.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor="monitor-records-search">
          <span className="block text-muted-foreground">{t("common.search")}</span>
          <input
            id="monitor-records-search"
            name="q"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={t("doctorView.searchHint")}
            className="mt-1 h-9 w-56 rounded-md border border-border px-2"
          />
        </label>
      </div>
      {data ? (
        <p className="text-xs text-muted-foreground">
          {data.named ? t("monitor.rec.notice") : t("monitor.rec.masked")}
          {expiresAt ? ` ${t("monitor.rec.openUntil", { time: clockTime(expiresAt, locale) })}` : ""}
        </p>
      ) : null}

      {availableFacilities.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("monitor.noFacilities")}</p>
      ) : needsReason ? (
        <AccessGate
          key={effectiveFacilityId}
          facilityId={effectiveFacilityId}
          facility={availableFacilities.find((f) => f.id === effectiveFacilityId)?.name ?? ""}
          onOpened={() => {
            setNeedsReason(false);
            setOpenedCount((n) => n + 1);
          }}
        />
      ) : !data ? (
        <Loading error={error} loading={t("common.loading")} />
      ) : error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {s ? (
        <>
          <StatGrid>
            <Stat label={t("monitor.rec.visits")} value={whole.format(s.visits)} hint={visitBreakdownParts.join(" · ")} />
            <Stat label={t("doctorView.patients")} value={whole.format(s.patients)} />
            <Stat label={t("monitor.rec.seenByDoctor")} value={whole.format(s.seen)} />
            <Stat label={t("monitor.rec.medianWait")} value={s.median_wait_minutes != null ? t("monitor.unitMin", { n: Math.round(s.median_wait_minutes) }) : "—"} />
            <Stat label={t("doctorView.medicines")} value={whole.format(s.medicines)} hint={t("monitor.rec.dispensedOf", { n: s.medicines_dispensed })} />
            <Stat label={t("doctorView.labTests")} value={whole.format(s.lab_tests)} />
            <Stat label={t("doctorView.imaging")} value={whole.format(s.imaging)} />
            <Stat label={t("diagnostics.outsourced")} value={whole.format(s.outsourced)} />
            <Stat label={t("monitor.rec.resultsPending")} value={whole.format(s.results_pending)} tone={s.results_pending ? "text-amber-700" : undefined} />
          </StatGrid>
          {data!.records.length === 0 ? <p className="text-sm text-muted-foreground">{t("doctorView.none")}</p> : null}
          <div className="space-y-2">
            {data!.records.map((r) => <Record key={r.visit_id} r={r} multiDay={multiDay} />)}
          </div>
          {data!.total > 0 ? (
            <TablePager
              count={data!.total}
              page={page}
              rowsPerPage={pageSize}
              onPageChange={(next) => setPageAt({ filter, page: next })}
              onRowsPerPageChange={(size) => {
                setPageSize(size);
                setPageAt({ filter, page: 0 });
              }}
              rowsPerPageOptions={[25, 50, 100]}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
