"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Calendar as CalendarIcon,
  CheckCircle2,
  Clock,
  Filter,
  Plus,
  Search,
  User,
  Video,
  X,
} from "lucide-react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { listDepartments, type Department } from "@/features/admin/api/departments";
import {
  checkInAppointment,
  listAppointments,
  listAppointmentServices,
  updateAppointment,
} from "@/features/appointments/api";
import { BookAppointmentModal } from "@/features/appointments/components/BookAppointmentModal";
import { CancelAppointmentModal } from "@/features/appointments/components/CancelAppointmentModal";
import { RescheduleAppointmentModal } from "@/features/appointments/components/RescheduleAppointmentModal";
import { ServiceCatalogueModal } from "@/features/appointments/components/ServiceCatalogueModal";
import { appointmentActions, checkInOutcome } from "@/features/appointments/deskLogic";
import type {
  Appointment,
  AppointmentService,
  AppointmentStatus,
  AppointmentUpdate,
} from "@/features/appointments/types";
import { useGuardedWrites } from "@/features/appointments/useGuardedWrites";
import { handPatientToConsent } from "@/features/consent/handoff";
import { OnlineAppointmentRequests } from "@/features/receptionist/OnlineAppointmentRequests";
import { getUserFacingError } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { useLocale, type MessageKey } from "@/lib/i18n";

type Feedback = { tone: "success" | "warning"; text: string };

const FILTER_STATUSES: AppointmentStatus[] = [
  "booked",
  "confirmed",
  "checked_in",
  "completed",
  "cancelled",
  "no_show",
];

const STATUS_BADGE_STYLES: Record<AppointmentStatus, { bg: string; text: string }> = {
  booked: { bg: "bg-blue-50 dark:bg-blue-950/40", text: "text-blue-700 dark:text-blue-300" },
  confirmed: { bg: "bg-indigo-50 dark:bg-indigo-950/40", text: "text-indigo-700 dark:text-indigo-300" },
  checked_in: { bg: "bg-emerald-50 dark:bg-emerald-950/40", text: "text-emerald-700 dark:text-emerald-300" },
  completed: { bg: "bg-purple-50 dark:bg-purple-950/40", text: "text-purple-700 dark:text-purple-300" },
  cancelled: { bg: "bg-rose-50 dark:bg-rose-950/40", text: "text-rose-700 dark:text-rose-300" },
  no_show: { bg: "bg-amber-50 dark:bg-amber-950/40", text: "text-amber-700 dark:text-amber-300" },
  rescheduled: { bg: "bg-slate-50 dark:bg-slate-800", text: "text-slate-700 dark:text-slate-300" },
};

export default function AppointmentsPage() {
  const { t, locale, localizeField } = useLocale();
  const appointmentStatusLabel = useCallback(
    (status: AppointmentStatus) => t(`appointment.status.${status}` as MessageKey),
    [t],
  );
  const todayStr = useMemo(() => localToday(), []);

  const [selectedDate, setSelectedDate] = useState(todayStr);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [services, setServices] = useState<AppointmentService[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [referenceState, setReferenceState] = useState<"loading" | "ready" | "failed">("loading");

  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  // For the buttons on the cards. Each dialog shows its own errors.
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const [booking, setBooking] = useState(false);
  const [catalogueOpen, setCatalogueOpen] = useState(false);
  const [rescheduling, setRescheduling] = useState<Appointment | null>(null);
  const [cancelling, setCancelling] = useState<Appointment | null>(null);

  const { run, isBusy } = useGuardedWrites();

  const loadReferenceData = useCallback(async () => {
    setReferenceState("loading");
    try {
      const [deptRes, srvRes] = await Promise.all([listDepartments(), listAppointmentServices(true)]);
      setDepartments(deptRes.items ?? []);
      setServices(srvRes ?? []);
      setReferenceState("ready");
    } catch {
      setReferenceState("failed");
    }
  }, []);

  useEffect(() => {
    void loadReferenceData();
  }, [loadReferenceData]);

  // Fetch appointments whenever date changes
  const listRequest = useRef(0);
  const loadAppointments = useCallback(async () => {
    const request = ++listRequest.current;
    setLoading(true);
    setListError(null);
    try {
      const res = await listAppointments({
        date_from: selectedDate,
        date_to: selectedDate,
        status: statusFilter === "all" ? undefined : statusFilter,
      });
      if (request === listRequest.current) setAppointments(res);
    } catch (err) {
      if (request !== listRequest.current) return;
      setAppointments([]);
      setListError(getUserFacingError(err, t("receptionist.errLoadAppointments")));
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }, [selectedDate, statusFilter, t]);

  useEffect(() => {
    void loadAppointments();
  }, [loadAppointments]);

  const bookableDepartments = useMemo(
    () => departments.filter((department) => department.is_active && department.takes_appointments),
    [departments],
  );
  // An older service may still name a department that no longer takes bookings.
  const bookableServices = services.filter(
    (service) => service.is_active && (
      !service.department_id || bookableDepartments.some((department) => department.id === service.department_id)
    ),
  );
  const serviceDepartment = (service: AppointmentService) => {
    if (!service.department_id) return t("receptionist.anyDepartment");
    const department = departments.find((item) => item.id === service.department_id);
    return department
      ? localizeField(department.name, department.name_hi)
      : service.department_name ?? t("receptionist.anyDepartment");
  };
  // Same-named services differ only by department, so the department is part
  // of every label (QA 15 Dec 2026: three identical "OPD Consultation" rows).
  const serviceLabel = (service: AppointmentService) =>
    t("receptionist.serviceDurationMin", {
      name: `${localizeField(service.name, service.name_hi)} · ${serviceDepartment(service)}`,
      minutes: service.duration_minutes,
    });

  /** Shows the day the appointment is on now, or reloads the one already shown. */
  function showDay(date: string) {
    if (date !== selectedDate) setSelectedDate(date);
    else void loadAppointments();
  }

  async function handleCheckIn(appointmentId: string, isRetry = false) {
    setError(null);
    setFeedback(null);
    const payload = { priority: "normal" as const };
    try {
      const res = await run(`check-in:${appointmentId}`, payload, (key) =>
        checkInAppointment(appointmentId, payload, key),
      );
      if (!res) return;
      const outcome = checkInOutcome(res);
      if (outcome.tone === "success") {
        setFeedback({
          tone: "success",
          text: isRetry
            ? t("receptionist.feedbackTokenIssued", { token: outcome.token })
            : t("receptionist.feedbackCheckIn", { visit: outcome.visit, token: outcome.token }),
        });
      } else {
        const reason = outcome.known
          ? t(`receptionist.tokenReason.${outcome.reason}` as MessageKey)
          : t("receptionist.tokenReasonOther", { code: outcome.reason });
        setFeedback({
          tone: "warning",
          text: isRetry
            ? t("receptionist.feedbackRetryNoToken", { reason })
            : t("receptionist.feedbackCheckInNoToken", { visit: outcome.visit, reason }),
        });
      }
      void loadAppointments();
    } catch (err) {
      setError(getUserFacingError(err, t("receptionist.errCheckIn")));
    }
  }

  async function handleConfirm(appointmentId: string) {
    setError(null);
    const payload: AppointmentUpdate = { status: "confirmed" };
    try {
      const res = await run(`update:${appointmentId}`, payload, (key) =>
        updateAppointment(appointmentId, payload, key),
      );
      if (!res) return;
      setFeedback({ tone: "success", text: t("receptionist.feedbackConfirmed") });
      void loadAppointments();
    } catch (err) {
      setError(getUserFacingError(err, t("receptionist.errConfirmAppointment")));
    }
  }

  async function handleMarkNoShow(appointmentId: string) {
    setError(null);
    const payload: AppointmentUpdate = { status: "no_show" };
    try {
      const res = await run(`update:${appointmentId}`, payload, (key) =>
        updateAppointment(appointmentId, payload, key),
      );
      if (!res) return;
      setFeedback({ tone: "success", text: t("receptionist.feedbackNoShow") });
      void loadAppointments();
    } catch (err) {
      setError(getUserFacingError(err, t("receptionist.errUpdateAppointment")));
    }
  }

  async function handleMarkCompleted(appointmentId: string) {
    setError(null);
    const payload: AppointmentUpdate = { status: "completed" };
    try {
      const res = await run(`update:${appointmentId}`, payload, (key) =>
        updateAppointment(appointmentId, payload, key),
      );
      if (!res) return;
      setFeedback({ tone: "success", text: t("receptionist.feedbackCompleted") });
      void loadAppointments();
    } catch (err) {
      setError(getUserFacingError(err, t("receptionist.errUpdateAppointment")));
    }
  }

  const filteredAppointments = appointments.filter((appt) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      (appt.patient_name && appt.patient_name.toLowerCase().includes(q)) ||
      (appt.patient_uhid && appt.patient_uhid.toLowerCase().includes(q)) ||
      (appt.service_name && appt.service_name.toLowerCase().includes(q)) ||
      (appt.doctor_name && appt.doctor_name.toLowerCase().includes(q))
    );
  });

  return (
    <PageShell>
      <PageHeader
        title={t("receptionist.appointmentsTitle")}
        subtitle={t("receptionist.appointmentsSubtitle")}
        actions={
          <>
            <button
              type="button"
              onClick={() => setCatalogueOpen(true)}
              disabled={referenceState !== "ready"}
              className="inline-flex h-10 items-center rounded-md border border-border bg-card px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t("receptionist.catalogueServices")}
            </button>
            <button
              type="button"
              onClick={() => setBooking(true)}
              disabled={referenceState !== "ready"}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-white shadow-sm hover:bg-primary/90 disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t("receptionist.bookAppointment")}
            </button>
          </>
        }
      />

      {referenceState === "failed" && (
        <div role="alert" className="flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-5 w-5 text-rose-600 dark:text-rose-400" />
            <span>{t("receptionist.errLoadReference")}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadReferenceData()}
            className="rounded-md border border-rose-300 px-3 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:text-rose-300"
          >
            {t("common.retry")}
          </button>
        </div>
      )}

      <OnlineAppointmentRequests onBooked={() => void loadAppointments()} />

      {/* Notifications */}
      {feedback && (
        <div
          role="status"
          className={`flex items-center justify-between rounded-lg border p-4 text-sm ${
            feedback.tone === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"
              : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.tone === "success" ? (
              <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label={t("common.close")}
            className="opacity-70 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-5 w-5 text-rose-600 dark:text-rose-400" />
            <span>{error}</span>
          </div>
          <button type="button" onClick={() => setError(null)} aria-label={t("common.close")} className="text-rose-700 hover:text-rose-900">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Filter and Date Bar */}
      <div className="flex flex-col gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 md:flex-row md:items-center md:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <CalendarIcon className="h-4 w-4 text-slate-400" />
            <label htmlFor="appointments-date" className="text-sm font-medium text-slate-700 dark:text-slate-300">{t("common.date")}:</label>
            <input
              id="appointments-date"
              name="date"
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>

          <button
            type="button"
            onClick={() => setSelectedDate(todayStr)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium ${
              selectedDate === todayStr
                ? "bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-400"
            }`}
          >
            {t("common.today")}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Filter className="h-4 w-4 text-slate-400" />
            <select
              name="status"
              aria-label={t("common.status")}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <option value="all">{t("receptionist.allStatuses")}</option>
              {FILTER_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {appointmentStatusLabel(status)}
                </option>
              ))}
            </select>
          </div>

          <div className="relative">
            <Search className="absolute left-2.5 top-2 h-4 w-4 text-slate-400" />
            <input
              type="search"
              name="search"
              aria-label={t("receptionist.searchPatientDoctor")}
              placeholder={t("receptionist.searchPatientDoctor")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-48 rounded-md border border-slate-300 pl-8 pr-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 sm:w-64"
            />
          </div>
        </div>
      </div>

      {/* Appointments List */}
      <div>
        {loading ? (
          <div className="flex h-48 items-center justify-center rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <span className="text-sm text-slate-500">{t("receptionist.loadingAppointments")}</span>
          </div>
        ) : listError ? (
          <div role="alert" className="flex flex-col items-center justify-center gap-3 rounded-xl border border-rose-200 bg-rose-50 p-12 text-center text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
            <AlertCircle className="h-8 w-8 text-rose-500" />
            <span>{listError}</span>
            <button
              type="button"
              onClick={() => void loadAppointments()}
              className="rounded-md border border-rose-300 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:text-rose-300"
            >
              {t("common.retry")}
            </button>
          </div>
        ) : filteredAppointments.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center dark:border-slate-800 dark:bg-slate-900">
            <CalendarIcon className="h-10 w-10 text-slate-400" />
            <h3 className="mt-3 text-base font-semibold text-slate-900 dark:text-slate-100">
              {t("receptionist.noAppointments")}
            </h3>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              {t("receptionist.noAppointmentsForDate", { date: formatDate(selectedDate, locale) })}
            </p>
            <button
              type="button"
              onClick={() => setBooking(true)}
              disabled={referenceState !== "ready"}
              className="mt-4 inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              {t("receptionist.bookAppointment")}
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {filteredAppointments.map((appt) => {
              const badgeStyle = STATUS_BADGE_STYLES[appt.status] ?? {
                bg: "bg-slate-100",
                text: "text-slate-700",
              };
              const catalogueService = services.find((s) => s.id === appt.service_id);
              const serviceDisplay = catalogueService
                ? localizeField(catalogueService.name, catalogueService.name_hi)
                : appt.service_name;
              const actions = appointmentActions(appt.status);
              const checkInBusy = isBusy(`check-in:${appt.id}`);
              const updateBusy = isBusy(`update:${appt.id}`);

              return (
                <div
                  key={appt.id}
                  className="relative flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-indigo-200 hover:shadow-md dark:border-slate-800 dark:bg-slate-900"
                >
                  <div>
                    {/* Time and Badges */}
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                        <Clock className="h-4 w-4 text-indigo-500" />
                        <span>{appt.start_time} - {appt.end_time}</span>
                        <span className="text-xs text-slate-400">({t("receptionist.minutesShort", { minutes: appt.duration_minutes })})</span>
                      </div>
                      <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${badgeStyle.bg} ${badgeStyle.text}`}>
                        {appointmentStatusLabel(appt.status)}
                      </span>
                    </div>

                    {/* Patient Info */}
                    <div className="mt-4">
                      <div className="flex items-center gap-2">
                        <User className="h-4 w-4 text-slate-400" />
                        <h4 className="font-semibold text-slate-900 dark:text-slate-100">
                          {appt.patient_name || t("receptionist.unknownPatient")}
                        </h4>
                      </div>
                      <p className="ml-6 text-xs text-slate-500 dark:text-slate-400">
                        {t("receptionist.labelUhid")}: {appt.patient_uhid || t("patient.uhidPending")}
                      </p>
                    </div>

                    {/* Department, Doctor, Service */}
                    <div className="mt-3 space-y-1 text-xs text-slate-600 dark:text-slate-400">
                      <div>
                        <span className="font-medium text-slate-700 dark:text-slate-300">{t("receptionist.department")}: </span>
                        {localizeField(appt.department_name || t("receptionist.generalClinic"), appt.department_name_hi)}
                      </div>
                      <div>
                        <span className="font-medium text-slate-700 dark:text-slate-300">{t("receptionist.labelProvider")}: </span>
                        {appt.doctor_name || t("receptionist.anyAvailableProvider")}
                      </div>
                      <div>
                        <span className="font-medium text-slate-700 dark:text-slate-300">{t("receptionist.labelService")}: </span>
                        {serviceDisplay}
                      </div>
                    </div>

                    {/* Walk-in & Teleconsult flags */}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {appt.is_walk_in && (
                        <span className="inline-flex items-center rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                          {t("receptionist.walkInBadge")}
                        </span>
                      )}
                      {appt.is_teleconsult && (
                        <span className="inline-flex items-center gap-1 rounded bg-sky-50 px-2 py-0.5 text-xs text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                          <Video className="h-3 w-3" />
                          {t("receptionist.teleconsultUnavailableBadge")}
                        </span>
                      )}
                    </div>

                    {appt.notes && (
                      <p className="mt-2 text-xs italic text-slate-500">
                        &ldquo;{appt.notes}&rdquo;
                      </p>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="mt-5 border-t border-slate-100 pt-3 dark:border-slate-800">
                    {actions.checkIn && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCheckIn(appt.id)}
                            disabled={checkInBusy || updateBusy || appt.appointment_date !== todayStr}
                            title={appt.appointment_date !== todayStr ? t("receptionist.checkInTodayOnly") : undefined}
                            className="flex-1 whitespace-nowrap rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            {checkInBusy ? t("common.loading") : t("receptionist.checkIn")}
                          </button>
                          {actions.confirm && (
                            <button
                              type="button"
                              onClick={() => void handleConfirm(appt.id)}
                              disabled={checkInBusy || updateBusy}
                              className="whitespace-nowrap rounded-md border border-indigo-300 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-800 dark:text-indigo-300"
                            >
                              {t("receptionist.confirmAppointment")}
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {actions.reschedule && (
                            <button
                              type="button"
                              onClick={() => setRescheduling(appt)}
                              disabled={checkInBusy || updateBusy}
                              className="whitespace-nowrap rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-400"
                            >
                              {t("receptionist.reschedule")}
                            </button>
                          )}
                          {actions.cancel && (
                            <button
                              type="button"
                              onClick={() => setCancelling(appt)}
                              disabled={checkInBusy || updateBusy}
                              className="whitespace-nowrap rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-400"
                            >
                              {t("common.cancel")}
                            </button>
                          )}
                          {appt.appointment_date <= todayStr && (
                            <button
                              type="button"
                              onClick={() => void handleMarkNoShow(appt.id)}
                              disabled={checkInBusy || updateBusy}
                              className="whitespace-nowrap rounded-md border border-amber-300 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-800 dark:text-amber-300"
                            >
                              {t("receptionist.markNoShow")}
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {appt.status === "checked_in" && (
                      <div className="space-y-2">
                        <div
                          className={`flex flex-wrap items-center justify-between gap-1 text-xs ${
                            appt.token_id
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-amber-700 dark:text-amber-400"
                          }`}
                        >
                          <span>{t("receptionist.checkedInAtArrival")}</span>
                          <span className="font-semibold">
                            {appt.token_id
                              ? t("receptionist.readyForConsultation")
                              : t("receptionist.tokenPendingLabel")}
                          </span>
                        </div>
                        {appt.token_display && (
                          <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-emerald-50 px-2.5 py-1 text-xs text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
                            <span className="font-mono font-semibold">{appt.token_display}</span>
                            {appt.token_doctor_name && (
                              <span className="text-emerald-700/90 dark:text-emerald-300/90">
                                · {appt.token_doctor_name}
                              </span>
                            )}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          {!appt.token_id && (
                            <button
                              type="button"
                              onClick={() => void handleCheckIn(appt.id, true)}
                              disabled={checkInBusy || updateBusy}
                              className="whitespace-nowrap rounded-md bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                            >
                              {checkInBusy ? t("common.loading") : t("receptionist.retryIssueToken")}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleMarkCompleted(appt.id)}
                            disabled={checkInBusy || updateBusy}
                            className="whitespace-nowrap rounded-md border border-emerald-300 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-800 dark:text-emerald-300"
                          >
                            {t("receptionist.markCompleted")}
                          </button>
                          <Link
                            href="/consent"
                            onClick={() =>
                              handPatientToConsent({
                                id: appt.patient_id,
                                full_name: appt.patient_name ?? "",
                                uhid: appt.patient_uhid ?? null,
                              })
                            }
                            className="whitespace-nowrap rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                          >
                            {t("consent.recordConsent")}
                          </Link>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {booking ? (
        <BookAppointmentModal
          initialDate={selectedDate < todayStr ? todayStr : selectedDate}
          departments={bookableDepartments}
          services={bookableServices}
          serviceLabel={serviceLabel}
          onClose={() => setBooking(false)}
          onBooked={(created) => {
            setBooking(false);
            setFeedback({ tone: "success", text: t("receptionist.feedbackBooked") });
            showDay(created.appointment_date);
          }}
        />
      ) : null}

      {catalogueOpen ? (
        <ServiceCatalogueModal
          services={services}
          departments={bookableDepartments}
          departmentName={serviceDepartment}
          onClose={() => setCatalogueOpen(false)}
          onSaved={(saved) => {
            setServices((prev) =>
              prev.some((service) => service.id === saved.id)
                ? prev.map((service) => (service.id === saved.id ? saved : service))
                : [...prev, saved],
            );
          }}
        />
      ) : null}

      {rescheduling ? (
        <RescheduleAppointmentModal
          appointment={rescheduling}
          onClose={() => setRescheduling(null)}
          onMoved={(moved) => {
            setRescheduling(null);
            setFeedback({ tone: "success", text: t("receptionist.feedbackRescheduled") });
            showDay(moved.appointment_date);
          }}
        />
      ) : null}

      {cancelling ? (
        <CancelAppointmentModal
          appointment={cancelling}
          onClose={() => setCancelling(null)}
          onCancelled={() => {
            setCancelling(null);
            setFeedback({ tone: "success", text: t("receptionist.feedbackCancelled") });
            void loadAppointments();
          }}
        />
      ) : null}
    </PageShell>
  );
}
