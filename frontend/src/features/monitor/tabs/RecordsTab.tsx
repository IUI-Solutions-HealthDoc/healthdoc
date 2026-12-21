"use client";

/**
 * Control room, Patient records tab: each visit at one facility with the
 * patient's name, arrival and consultation times, the doctor, diagnosis,
 * medicines and whether the pharmacy dispensed them, lab results and imaging
 * reports. Read only; the server records every view in the facility's audit log.
 */
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import { formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";
import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";

import { Loading, Stat, StatGrid, whole } from "../charts";
import { useControlRoom } from "../ControlRoomContext";
import { formatDispenseStatus, formatMonitorError } from "../formatters";
import { getPatientRecords, type PatientRecord, type PatientRecords } from "../recordsApi";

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

function visitTime(iso: string | null, multiDay: boolean, locale: "en" | "hi"): string {
  if (!iso) return "—";
  if (multiDay) return formatDateTime(iso, "Asia/Kolkata", locale);
  return new Date(iso).toLocaleTimeString(locale === "hi" ? "hi-IN" : "en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
  });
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
  const { locale, t } = useLocale();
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
            <p>{[r.visit_number, r.department ?? "—"].filter(Boolean).join(" · ")}</p>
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
                      {Object.entries(l.result).map(([k, v]) => `${k}: ${String(v)}`).join(" · ")}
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

export function RecordsTab() {
  const { t } = useLocale();
  const { board, district, facilityId: sharedFacilityId, setFacilityId: setSharedFacilityId } = useControlRoom();
  const searchParams = useSearchParams();
  const queryFacilityId = searchParams?.get("facility_id") ?? "";

  const availableFacilities = useMemo(
    () => (board.data?.facilities ?? []).map((f) => ({ id: f.facility_id, name: f.name })),
    [board.data],
  );

  const [selectedFacilityId, setSelectedFacilityId] = useState("");
  const [typedFrom, setTypedFrom] = useState(istToday);
  const [typedTo, setTypedTo] = useState(istToday);
  const [dateFrom, setDateFrom] = useState(istToday);
  const [dateTo, setDateTo] = useState(istToday);
  const [doctorId, setDoctorId] = useState("");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<PatientRecords | null>(null);
  const [error, setError] = useState<string | null>(null);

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
      setDoctorId("");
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

  const load = useCallback(async () => {
    if (!effectiveFacilityId) {
      setData(null);
      setError(null);
      return;
    }
    if (rangeError) {
      setData(null);
      setError(rangeError);
      return;
    }
    setData(null);
    setError(null);
    try {
      const out = await getPatientRecords({
        facilityId: effectiveFacilityId,
        district,
        dateFrom,
        dateTo,
        doctorId: doctorId || undefined,
        q: q || undefined,
      });
      setData(out);
      setError(null);
    } catch (reason) {
      setError(formatMonitorError(reason, t("monitor.rec.errLoad"), t));
    }
  }, [effectiveFacilityId, district, dateFrom, dateTo, doctorId, q, rangeError, t]);

  useEffect(() => {
    void load();
  }, [load]);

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
                setDoctorId("");
              }}
              className="mt-1 h-9 rounded-md border border-border bg-card pl-2.5 pr-9"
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
            className="mt-1 rounded-md border border-border px-2 py-1.5"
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
            className="mt-1 rounded-md border border-border px-2 py-1.5"
          />
        </label>
        <label htmlFor="monitor-records-doctor">
          <span className="block text-muted-foreground">{t("diagnostics.doctor")}</span>
          <select
            id="monitor-records-doctor"
            name="doctor_user_id"
            value={doctorId}
            onChange={(e) => setDoctorId(e.target.value)}
            className="mt-1 rounded-md border border-border px-2 py-1.5"
          >
            <option value="">{t("diagnostics.all")}</option>
            {(data?.doctors ?? []).map((d) => (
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
            className="mt-1 rounded-md border border-border px-2 py-1.5"
          />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">{data && !data.named ? t("monitor.rec.masked") : t("monitor.rec.notice")}</p>

      {availableFacilities.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("monitor.noFacilities")}</p>
      ) : !data ? (
        <Loading error={error} loading={t("common.loading")} />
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
          {data!.truncated ? <p className="text-xs text-amber-800">{t("diagnostics.truncated")}</p> : null}
        </>
      ) : null}
    </div>
  );
}
