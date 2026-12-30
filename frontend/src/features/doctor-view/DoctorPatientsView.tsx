"use client";

/**
 * Whom a doctor saw, what they prescribed and which tests they ordered, with
 * daily figures. A doctor sees their own; the administrator picks a doctor.
 * A failed load says so instead of showing "no patients".
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { ApiError } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { OutsourcedBadge } from "@/features/diagnostics/OutsourcedBadge";

import { getDoctorPatients, listDoctors, type DoctorPatients, type DoctorSummary } from "./api";

function istToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function shiftDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const FIGURES: [keyof DoctorPatients["totals"], MessageKey][] = [
  ["patients", "doctorView.patients"],
  ["opd", "doctorView.opd"],
  ["ipd", "doctorView.ipd"],
  ["prescriptions", "doctorView.prescriptions"],
  ["medicines", "doctorView.medicines"],
  ["lab_tests", "doctorView.labTests"],
  ["imaging", "doctorView.imaging"],
  ["outsourced", "diagnostics.outsourced"],
];

export function DoctorPatientsView({ pickDoctor = false }: { pickDoctor?: boolean }) {
  const { t } = useLocale();
  const [dateTo, setDateTo] = useState(istToday);
  const [dateFrom, setDateFrom] = useState(istToday);
  const [doctors, setDoctors] = useState<DoctorSummary[] | null>(null);
  const [doctorId, setDoctorId] = useState("");
  const [data, setData] = useState<DoctorPatients | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // Refresh often brings back the same rows, and then nothing on the page
  // moved: people pressed it again and again (bug sheet, 29 Dec 2026).
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  // Only the newest request may write the page: a slow reply for the doctor
  // chosen before must not appear under the name of the one chosen now.
  const request = useRef(0);

  useEffect(() => {
    if (!pickDoctor) return;
    listDoctors()
      .then((rows) => {
        setDoctors(rows);
        if (rows.length) setDoctorId((current) => current || rows[0].id);
      })
      .catch((reason) => setError(reason instanceof ApiError ? reason.message : t("doctorView.errLoad")));
  }, [pickDoctor, t]);

  const load = useCallback(async () => {
    if (pickDoctor && !doctorId) return;
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setError(t("doctorView.errInvalidDateRange"));
      return;
    }
    const current = ++request.current;
    setLoading(true);
    try {
      const next = await getDoctorPatients(dateFrom, dateTo, pickDoctor ? doctorId : undefined);
      if (current !== request.current) return;
      setData(next);
      setUpdatedAt(new Date());
      setError(null);
    } catch (reason) {
      if (current === request.current) setError(reason instanceof ApiError ? reason.message : t("doctorView.errLoad"));
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [dateFrom, dateTo, doctorId, pickDoctor, t]);

  useEffect(() => { void load(); }, [load]);

  const q = query.trim().toLowerCase();
  const patients = (data?.patients ?? []).filter((p) =>
    !q || (p.patient_name ?? "").toLowerCase().includes(q) || (p.patient_uhid ?? "").toLowerCase().includes(q),
  );
  const multiDay = dateFrom !== dateTo;

  return (
    <PageShell>
      <PageHeader
        title={pickDoctor ? t("doctorView.adminTitle") : t("doctorView.title")}
        subtitle={t("doctorView.intro")}
        actions={
          <>
            {updatedAt ? (
              <span role="status" className="text-xs text-muted-foreground">
                {t("common.updatedAt", {
                  time: updatedAt.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", second: "2-digit" }),
                })}
              </span>
            ) : null}
            <RefreshButton
              onClick={() => void load()}
              loading={loading}
              disabled={pickDoctor && !doctorId}
            />
          </>
        }
      />

      <div className="flex flex-wrap items-end gap-3 text-sm">
        {pickDoctor ? (
          <label htmlFor="doctor-activity-doctor">
            <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.doctor")}</span>
            <select
              id="doctor-activity-doctor"
              name="doctor_id"
              value={doctorId}
              disabled={!doctors?.length}
              onChange={(e) => { setData(null); setError(null); setDoctorId(e.target.value); }}
              className="mt-1.5 h-9 min-w-[11rem] rounded-md border border-border bg-card pl-2.5 pr-9 text-sm"
            >
              <option value="">
                {doctors === null
                  ? t("common.loading")
                  : doctors.length
                    ? t("doctorView.pickDoctor")
                    : t("doctorView.noDoctors")}
              </option>
              {(doctors ?? []).map((d) => (
                <option key={d.id} value={d.id}>{d.name}{d.department ? ` · ${d.department}` : ""}</option>
              ))}
            </select>
          </label>
        ) : null}
        <label htmlFor="doctor-activity-from">
          <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.from")}</span>
          <input id="doctor-activity-from" name="date_from" type="date" value={dateFrom} max={dateTo} onChange={(e) => setDateFrom(e.target.value)}
            className="mt-1.5 h-9 rounded-md border border-border bg-card px-2.5 text-sm" />
        </label>
        <label htmlFor="doctor-activity-to">
          <span className="block text-xs font-medium text-muted-foreground">{t("diagnostics.to")}</span>
          <input id="doctor-activity-to" name="date_to" type="date" value={dateTo} min={dateFrom} onChange={(e) => setDateTo(e.target.value)}
            className="mt-1.5 h-9 rounded-md border border-border bg-card px-2.5 text-sm" />
        </label>
        <div className="flex gap-2">
          <button type="button" className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted"
            onClick={() => { const d = istToday(); setDateFrom(d); setDateTo(d); }}>{t("doctorView.today")}</button>
          <button type="button" className="rounded-md border border-border px-3 py-2"
            onClick={() => { const d = istToday(); setDateFrom(shiftDays(d, -6)); setDateTo(d); }}>{t("doctorView.last7")}</button>
          <button type="button" className="rounded-md border border-border px-3 py-2"
            onClick={() => { const d = istToday(); setDateFrom(shiftDays(d, -29)); setDateTo(d); }}>{t("doctorView.last30")}</button>
        </div>
        <label htmlFor="doctor-activity-search">
          <span className="block text-muted-foreground">{t("common.search")}</span>
          <input id="doctor-activity-search" name="patient_search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("doctorView.searchHint")}
            className="mt-1 rounded-md border border-border px-2 py-2" />
        </label>
      </div>

      {pickDoctor && doctors && doctors.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("doctorView.noDoctors")}</p>
      ) : null}
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      {!data && !error && !(pickDoctor && doctors !== null && doctors.length === 0) ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : null}

      {data ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
            {FIGURES.map(([field, key]) => (
              <div key={field} className="rounded-md border border-border p-3">
                <div className="text-xs text-muted-foreground">{t(key)}</div>
                <div className="text-2xl font-semibold">{data.totals[field] as number}</div>
              </div>
            ))}
          </div>

          {multiDay ? (
            <section className="surface-card overflow-x-auto p-4">
              <h2 className="mb-2 font-semibold">{t("doctorView.daily")}</h2>
              <table className="min-w-full border-collapse text-sm">
                <thead className="bg-muted">
                  <tr>
                    <th className="px-3 py-2 text-left">{t("doctorView.day")}</th>
                    {FIGURES.map(([field, key]) => <th key={field} className="px-3 py-2 text-right">{t(key)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {data.daily.map((day) => (
                    <tr key={day.day} className="border-b border-border">
                      <td className="px-3 py-2 whitespace-nowrap">
                        {new Date(`${day.day}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })}
                      </td>
                      {FIGURES.map(([field]) => <td key={field} className="px-3 py-2 text-right">{day[field] as number}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : null}

          <section className="space-y-3">
            <h2 className="font-semibold">{t("doctorView.patientList", { count: patients.length })}</h2>
            {patients.length === 0 ? <p className="text-sm text-muted-foreground">{t("doctorView.none")}</p> : null}
            {patients.map((p) => (
              <article key={p.encounter_id} className="surface-card space-y-2 p-4 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    {!pickDoctor && p.visit_id ? (
                      <Link
                        href={`/doctor/consultation?visit_id=${encodeURIComponent(p.visit_id)}`}
                        className="text-base font-semibold text-primary hover:underline"
                      >
                        {p.patient_name ?? "—"}
                      </Link>
                    ) : (
                      <span className="text-base font-semibold">{p.patient_name ?? "—"}</span>
                    )}
                    <span className="ml-2 font-mono text-xs text-muted-foreground">{p.patient_uhid}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {[p.patient_age_years != null ? `${p.patient_age_years}y` : null, p.patient_sex].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="rounded bg-muted px-1.5 py-0.5 uppercase">{p.visit_type}</span>
                    <span>
                      {new Date(p.seen_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}
                    </span>
                    {!pickDoctor && p.visit_id ? (
                      <Link
                        href={`/doctor/consultation?visit_id=${encodeURIComponent(p.visit_id)}`}
                        className="rounded-md border border-primary/30 bg-primary/5 px-2 py-0.5 font-medium text-primary hover:bg-primary/10"
                      >
                        {t("doctorView.openConsultation")}
                      </Link>
                    ) : null}
                  </div>
                </div>
                {p.chief_complaint ? <p><span className="text-muted-foreground">{t("doctorView.complaint")}:</span> {p.chief_complaint}</p> : null}
                {p.diagnoses.length ? <p><span className="text-muted-foreground">{t("doctorView.diagnosis")}:</span> {p.diagnoses.join("; ")}</p> : null}
                <div>
                  <span className="text-muted-foreground">{t("doctorView.prescribed")}:</span>{" "}
                  {p.medicines.length === 0 ? t("doctorView.nothingPrescribed") : (
                    <ul className="ml-5 list-disc">
                      {p.medicines.map((m, i) => (
                        <li key={i}>
                          {m.medicine_name}
                          {[m.dosage, m.frequency, m.duration_days ? t("doctorView.days", { count: m.duration_days }) : null, m.route]
                            .filter(Boolean).map((v) => ` · ${v}`).join("")}
                          {m.stopped ? <span className="ml-1 text-xs font-medium text-danger">({t("medicineStop.tag")})</span> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                {p.diagnostics.length ? (
                  <div>
                    <span className="text-muted-foreground">{t("doctorView.tests")}:</span>
                    <ul className="ml-5 list-disc">
                      {p.diagnostics.map((d, i) => (
                        <li key={i}>
                          {d.name}
                          <span className="ml-1 text-xs capitalize text-muted-foreground">({d.status.replaceAll("_", " ")})</span>
                          <OutsourcedBadge processing={d.processing} partner={d.partner_lab} />
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </article>
            ))}
            {data.truncated ? <p className="text-xs text-amber-800">{t("diagnostics.truncated")}</p> : null}
          </section>
        </>
      ) : null}
    </PageShell>
  );
}
