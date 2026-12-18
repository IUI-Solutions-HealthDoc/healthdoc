"use client";

/**
 * Control room, Patient records tab: each visit at one facility with the
 * patient's name, arrival and consultation times, the doctor, diagnosis,
 * medicines and whether the pharmacy dispensed them, lab results and imaging
 * reports. Read only; the server records every view in the facility's audit log.
 */
import { useCallback, useEffect, useState } from "react";

import { ApiError, formatDateTime } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";
import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";

import { Loading, Stat, StatGrid, whole } from "../charts";
import { getPatientRecords, type PatientRecord, type PatientRecords } from "../recordsApi";

function istToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function visitTime(iso: string | null, multiDay: boolean): string {
  if (!iso) return "—";
  if (multiDay) return formatDateTime(iso, "Asia/Kolkata");
  return new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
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
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <article className="rounded-lg border border-border p-3 text-sm">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
        className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left">
        <span>
          <span className="text-base font-semibold">{r.patient_name}</span>
          <span className="ml-2 font-mono text-xs text-muted-foreground">{r.patient_uhid}</span>
          <span className="ml-2 text-xs text-muted-foreground">
            {[r.patient_age_years != null ? `${r.patient_age_years}y` : null, r.patient_sex ? sexLabel(t, r.patient_sex) : null].filter(Boolean).join(" · ")}
          </span>
          <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{formatVisitType(r.visit_type, t)}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {t("monitor.rec.arrived")} {visitTime(r.arrived_at, multiDay)} · {t("monitor.rec.seen")} {visitTime(r.seen_at, multiDay)}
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
            <p>{r.visit_number} · {r.department ?? "—"}</p>
            <p>{t("monitor.rec.arrived")}: {formatDateTime(r.arrived_at)}</p>
            <p>{t("monitor.rec.seen")}: {r.seen_at ? formatDateTime(r.seen_at) : "—"}</p>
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
                      {m.dispense_status.replaceAll("_", " ")}{m.quantity_dispensed ? ` (${m.quantity_dispensed})` : ""}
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
  const [facilityId, setFacilityId] = useState("");
  const [dateFrom, setDateFrom] = useState(istToday);
  const [dateTo, setDateTo] = useState(istToday);
  const [doctorId, setDoctorId] = useState("");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<PatientRecords | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(typed.trim()), 400);
    return () => window.clearTimeout(timer);
  }, [typed]);

  const load = useCallback(async () => {
    setData(null);
    try {
      const out = await getPatientRecords({ facilityId: facilityId || undefined, dateFrom, dateTo, doctorId: doctorId || undefined, q: q || undefined });
      setData(out);
      setError(null);
      if (!facilityId) setFacilityId(out.facility_id);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("monitor.rec.errLoad"));
    }
  }, [facilityId, dateFrom, dateTo, doctorId, q, t]);

  useEffect(() => { void load(); }, [load]);

  const s = data?.summary;
  const todayStr = istToday();
  const multiDay = dateFrom !== dateTo;
  const visitBreakdownParts = s
    ? [
        `${t("doctorView.opd")} ${s.opd}`,
        `${t("doctorView.ipd")} ${s.ipd}`,
        ...(s.emergency ? [`${t("monitor.rec.visitTypeEmergency")} ${s.emergency}`] : []),
        ...(s.day_care ? [`${t("monitor.rec.visitTypeDayCare")} ${s.day_care}`] : []),
      ]
    : [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        {data && data.facilities.length > 1 ? (
          <label>
            <span className="block text-muted-foreground">{t("monitor.rec.facility")}</span>
            <select value={facilityId} onChange={(e) => { setFacilityId(e.target.value); setDoctorId(""); }}
              className="mt-1 rounded-md border border-border px-2 py-1.5">
              {data.facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
        ) : null}
        <label>
          <span className="block text-muted-foreground">{t("diagnostics.from")}</span>
          <input type="date" value={dateFrom} max={dateTo && dateTo < todayStr ? dateTo : todayStr} onChange={(e) => setDateFrom(e.target.value)}
            className="mt-1 rounded-md border border-border px-2 py-1.5" />
        </label>
        <label>
          <span className="block text-muted-foreground">{t("diagnostics.to")}</span>
          <input type="date" value={dateTo} min={dateFrom} max={todayStr} onChange={(e) => setDateTo(e.target.value)}
            className="mt-1 rounded-md border border-border px-2 py-1.5" />
        </label>
        <label>
          <span className="block text-muted-foreground">{t("diagnostics.doctor")}</span>
          <select value={doctorId} onChange={(e) => setDoctorId(e.target.value)} className="mt-1 rounded-md border border-border px-2 py-1.5">
            <option value="">{t("diagnostics.all")}</option>
            {(data?.doctors ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>
        <label>
          <span className="block text-muted-foreground">{t("common.search")}</span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t("doctorView.searchHint")}
            className="mt-1 rounded-md border border-border px-2 py-1.5" />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">{data && !data.named ? t("monitor.rec.masked") : t("monitor.rec.notice")}</p>

      {!data ? <Loading error={error} loading={t("common.loading")} /> : null}
      {s ? (
        <>
          <StatGrid>
            <Stat label={t("monitor.rec.visits")} value={whole.format(s.visits)} hint={visitBreakdownParts.join(" · ")} />
            <Stat label={t("doctorView.patients")} value={whole.format(s.patients)} />
            <Stat label={t("monitor.rec.seenByDoctor")} value={whole.format(s.seen)} />
            <Stat label={t("monitor.rec.medianWait")} value={s.median_wait_minutes != null ? `${Math.round(s.median_wait_minutes)} min` : "—"} />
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
