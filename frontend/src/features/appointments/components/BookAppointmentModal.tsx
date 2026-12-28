"use client";

import { useEffect, useId, useState, type FormEvent } from "react";

import { Modal } from "@/components/ui/Modal";
import type { Department } from "@/features/admin/api/departments";
import type { PatientSearchResult } from "@/features/receptionist/types";
import { getUserFacingError } from "@/lib/api";
import { localToday } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { createAppointment } from "../api";
import { defaultStartTime, isStartTime, startTimeHasPassed } from "../deskLogic";
import type { Appointment, AppointmentCreate, AppointmentService } from "../types";
import { useBookableProviders } from "../useBookableProviders";
import { useGuardedWrites } from "../useGuardedWrites";
import { AppointmentPatientPicker } from "./AppointmentPatientPicker";
import { ProviderSelect } from "./ProviderSelect";
import { ERROR_BOX, FIELD, FIELD_ERROR, LABEL, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./dialogStyles";

type Missing = "patient" | "department" | "date" | "time";
/** A walk-in is here now; a teleconsultation is not. So one or the other. */
type Mode = "booked" | "walk_in" | "teleconsult";

/**
 * Books one appointment. Mounted only while open, so closing it clears it, and
 * its errors stay inside it: they used to show on the page behind as well and
 * were still there after the dialog was closed.
 */
export function BookAppointmentModal({ initialDate, departments, services, serviceLabel, onClose, onBooked }: {
  initialDate: string;
  /** Only the ones that take appointments. */
  departments: Department[];
  /** Only active ones. */
  services: AppointmentService[];
  serviceLabel: (service: AppointmentService) => string;
  onClose: () => void;
  onBooked: (appointment: Appointment) => void;
}) {
  const { t, localizeField } = useLocale();
  const formId = useId();
  const today = localToday();
  const { run, isBusy } = useGuardedWrites();
  const [patient, setPatient] = useState<PatientSearchResult | null>(null);
  const [departmentId, setDepartmentId] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [doctorId, setDoctorId] = useState("");
  const [date, setDate] = useState(initialDate);
  const [time, setTime] = useState(() => defaultStartTime(initialDate));
  // Until the desk types a time, it follows the date: a quarter-hour from now
  // today, the morning on another day.
  const [timeTyped, setTimeTyped] = useState(false);
  const [duration, setDuration] = useState("15");
  const [mode, setMode] = useState<Mode>("booked");
  const [notes, setNotes] = useState("");
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const roster = useBookableProviders(date, departmentId);
  const { loading: rosterLoading, providers } = roster;
  // A doctor chosen for one date or department may not be on duty for another.
  useEffect(() => {
    if (rosterLoading || !doctorId) return;
    if (!providers.some((provider) => provider.staff_user_id === doctorId)) setDoctorId("");
  }, [rosterLoading, providers, doctorId]);

  const busy = isBusy("book");
  const timePassed = mode !== "walk_in" && startTimeHasPassed(date, time);
  const durationMinutes = /^\d{1,3}$/.test(duration) ? Number(duration) : 0;
  const durationWrong = durationMinutes < 5 || durationMinutes > 240;
  const missing: Record<Missing, boolean> = {
    patient: !patient,
    department: !departmentId,
    date: !date || date < today,
    time: !isStartTime(time) || timePassed,
  };
  const chosenService = services.find((service) => service.id === serviceId);
  const offeredServices = services.filter(
    (service) => !departmentId || !service.department_id || service.department_id === departmentId,
  );

  function changeDepartment(next: string) {
    setDepartmentId(next);
    if (chosenService?.department_id && chosenService.department_id !== next) setServiceId("");
  }

  function changeService(next: string) {
    setServiceId(next);
    const service = services.find((item) => item.id === next);
    if (!service) return;
    setDuration(String(service.duration_minutes));
    if (service.department_id) setDepartmentId(service.department_id);
  }

  function changeDate(next: string) {
    setDate(next);
    if (!timeTyped) setTime(defaultStartTime(next));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    setError(null);
    const first = (["patient", "department", "date", "time"] as const).find((field) => missing[field]);
    if (first || !patient) {
      document.getElementById(`${formId}-${first ?? "patient"}`)?.focus();
      return;
    }
    if (durationWrong) {
      document.getElementById(`${formId}-duration`)?.focus();
      return;
    }
    const payload: AppointmentCreate = {
      patient_id: patient.id,
      department_id: departmentId,
      doctor_user_id: doctorId || null,
      service_id: serviceId || null,
      service_name: chosenService ? chosenService.name : t("receptionist.defaultConsultation"),
      duration_minutes: durationMinutes,
      appointment_date: date,
      start_time: time,
      is_walk_in: mode === "walk_in",
      is_teleconsult: mode === "teleconsult",
      notes: notes.trim() || null,
    };
    try {
      const created = await run("book", payload, (key) => createAppointment(payload, key));
      if (created) onBooked(created);
    } catch (reason) {
      setError(getUserFacingError(reason, t("receptionist.errBookAppointment")));
    }
  }

  const describedBy = (field: string, shown: boolean) => (shown ? `${formId}-${field}-error` : undefined);
  const showTimeError = timePassed || (tried && missing.time);

  return (
    <Modal
      open
      onClose={onClose}
      title={t("receptionist.bookAppointment")}
      size="form"
      keepOnOutsideClick
      disableClose={busy}
      actions={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={SECONDARY_BUTTON}>{t("common.cancel")}</button>
          <button type="submit" form={formId} disabled={busy} className={PRIMARY_BUTTON}>
            {busy ? t("common.loading") : t("receptionist.confirmBooking")}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} noValidate className="space-y-4">
        <p className="text-sm text-muted-foreground">{t("receptionist.bookingModalHint")}</p>
        {error ? <p role="alert" className={ERROR_BOX}>{error}</p> : null}

        <AppointmentPatientPicker
          id={`${formId}-patient`}
          patient={patient}
          onChange={setPatient}
          missing={tried && missing.patient}
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`${formId}-department`} className={LABEL}>{t("receptionist.department")} *</label>
            <select
              id={`${formId}-department`}
              name="department_id"
              value={departmentId}
              onChange={(event) => changeDepartment(event.target.value)}
              required
              aria-invalid={tried && missing.department ? true : undefined}
              aria-describedby={describedBy("department", tried && missing.department)}
              className={FIELD}
            >
              <option value="">{t("receptionist.selectDepartment")}</option>
              {departments.map((department) => (
                <option key={department.id} value={department.id}>
                  {localizeField(department.name, department.name_hi)}
                </option>
              ))}
            </select>
            {tried && missing.department ? (
              <p id={`${formId}-department-error`} className={FIELD_ERROR}>{t("receptionist.errSelectDepartment")}</p>
            ) : null}
          </div>

          <div>
            <label htmlFor={`${formId}-service`} className={LABEL}>{t("receptionist.serviceCatalogue")}</label>
            <select
              id={`${formId}-service`}
              name="service_id"
              value={serviceId}
              onChange={(event) => changeService(event.target.value)}
              className={FIELD}
            >
              <option value="">{t("receptionist.standardConsultation15")}</option>
              {offeredServices.map((service) => (
                <option key={service.id} value={service.id}>{serviceLabel(service)}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor={`${formId}-date`} className={LABEL}>{t("receptionist.appointmentDate")}</label>
            <input
              id={`${formId}-date`}
              name="appointment_date"
              type="date"
              value={date}
              min={today}
              onChange={(event) => changeDate(event.target.value)}
              required
              aria-invalid={tried && missing.date ? true : undefined}
              aria-describedby={describedBy("date", tried && missing.date)}
              className={FIELD}
            />
            {tried && missing.date ? (
              <p id={`${formId}-date-error`} className={FIELD_ERROR}>{t("receptionist.errBookingDate")}</p>
            ) : null}
          </div>

          <ProviderSelect
            id={`${formId}-doctor`}
            value={doctorId}
            onChange={setDoctorId}
            roster={roster}
            options={providers.map((provider) => ({ id: provider.staff_user_id, name: provider.staff_name }))}
            departmentChosen={Boolean(departmentId)}
          />

          <div>
            <label htmlFor={`${formId}-time`} className={LABEL}>{t("receptionist.startTime")}</label>
            <input
              id={`${formId}-time`}
              name="start_time"
              type="time"
              value={time}
              onChange={(event) => {
                setTime(event.target.value);
                setTimeTyped(true);
              }}
              required
              aria-invalid={showTimeError ? true : undefined}
              aria-describedby={describedBy("time", showTimeError)}
              className={FIELD}
            />
            {showTimeError ? (
              <p id={`${formId}-time-error`} className={FIELD_ERROR}>
                {t(timePassed ? "receptionist.errBookingTimePassed" : "receptionist.errBookingTime")}
              </p>
            ) : null}
          </div>

          <div>
            <label htmlFor={`${formId}-duration`} className={LABEL}>{t("receptionist.durationMinutes")}</label>
            <input
              id={`${formId}-duration`}
              name="duration_minutes"
              type="number"
              inputMode="numeric"
              min={5}
              max={240}
              value={duration}
              // The catalogue entry decides how long its own service takes.
              disabled={Boolean(chosenService)}
              onChange={(event) => setDuration(event.target.value)}
              aria-invalid={durationWrong ? true : undefined}
              aria-describedby={describedBy("duration", durationWrong)}
              className={FIELD}
            />
            {durationWrong ? (
              <p id={`${formId}-duration-error`} className={FIELD_ERROR}>{t("receptionist.errDuration")}</p>
            ) : null}
          </div>
        </div>

        <div className="space-y-2">
          {([["walk_in", "receptionist.walkInBooking"], ["teleconsult", "receptionist.teleconsultBooking"]] as const).map(([kind, label]) => (
            <label key={kind} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name={kind === "walk_in" ? "is_walk_in" : "is_teleconsult"}
                checked={mode === kind}
                onChange={(event) => setMode(event.target.checked ? kind : "booked")}
                className="h-4 w-4 accent-[var(--primary)]"
              />
              {t(label)}
            </label>
          ))}
          {mode === "teleconsult" ? (
            <p className="rounded-md bg-warning-muted p-3 text-sm">{t("receptionist.teleconsultNotice")}</p>
          ) : null}
        </div>

        <div>
          <label htmlFor={`${formId}-notes`} className={LABEL}>{t("receptionist.clinicalNotes")}</label>
          <textarea
            id={`${formId}-notes`}
            name="notes"
            rows={2}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder={t("receptionist.notesPlaceholder")}
            className={`${FIELD} h-auto py-2`}
          />
        </div>
      </form>
    </Modal>
  );
}
