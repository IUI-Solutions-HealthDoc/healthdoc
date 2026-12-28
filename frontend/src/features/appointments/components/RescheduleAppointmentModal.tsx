"use client";

import { useId, useMemo, useState, type FormEvent } from "react";

import { Modal } from "@/components/ui/Modal";
import { getUserFacingError } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { updateAppointment } from "../api";
import { isStartTime } from "../deskLogic";
import type { Appointment, AppointmentUpdate } from "../types";
import { useBookableProviders } from "../useBookableProviders";
import { useGuardedWrites } from "../useGuardedWrites";
import { ProviderSelect } from "./ProviderSelect";
import { ERROR_BOX, FIELD, FIELD_ERROR, LABEL, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./dialogStyles";

/** Moves an appointment to another date, time or doctor. Mounted only while open. */
export function RescheduleAppointmentModal({ appointment, onClose, onMoved }: {
  appointment: Appointment;
  onClose: () => void;
  onMoved: (appointment: Appointment) => void;
}) {
  const { t, locale } = useLocale();
  const formId = useId();
  const today = localToday();
  const { run, isBusy } = useGuardedWrites();
  const [date, setDate] = useState(appointment.appointment_date < today ? today : appointment.appointment_date);
  const [time, setTime] = useState(appointment.start_time);
  const [doctorId, setDoctorId] = useState(appointment.doctor_user_id ?? "");
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const roster = useBookableProviders(date, appointment.department_id);
  const busy = isBusy("move");
  const dateWrong = !date || date < today;
  const timeWrong = !isStartTime(time);

  // The doctor already booked stays in the list even when not on duty that day,
  // so that saving a new time does not quietly drop them.
  const options = useMemo(() => {
    const list = roster.providers.map((provider) => ({ id: provider.staff_user_id, name: provider.staff_name }));
    const current = appointment.doctor_user_id;
    if (current && !list.some((option) => option.id === current)) {
      list.unshift({ id: current, name: appointment.doctor_name ?? t("receptionist.bookedDoctor") });
    }
    return list;
  }, [roster.providers, appointment, t]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    setError(null);
    if (dateWrong || timeWrong) {
      document.getElementById(`${formId}-${dateWrong ? "date" : "time"}`)?.focus();
      return;
    }
    const payload: AppointmentUpdate = { appointment_date: date, start_time: time };
    if ((appointment.doctor_user_id ?? "") !== doctorId) payload.doctor_user_id = doctorId || null;
    try {
      const moved = await run("move", payload, (key) => updateAppointment(appointment.id, payload, key));
      if (moved) onMoved(moved);
    } catch (reason) {
      setError(getUserFacingError(reason, t("receptionist.errReschedule")));
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t("receptionist.rescheduleTitle")}
      keepOnOutsideClick
      disableClose={busy}
      actions={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={SECONDARY_BUTTON}>{t("common.close")}</button>
          <button type="submit" form={formId} disabled={busy} className={PRIMARY_BUTTON}>
            {busy ? t("common.loading") : t("receptionist.saveReschedule")}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} noValidate className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {appointment.patient_name || t("receptionist.unknownPatient")} · {formatDate(appointment.appointment_date, locale)}, {appointment.start_time}
        </p>
        {error ? <p role="alert" className={ERROR_BOX}>{error}</p> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`${formId}-date`} className={LABEL}>{t("receptionist.appointmentDate")}</label>
            <input
              id={`${formId}-date`}
              name="appointment_date"
              type="date"
              value={date}
              min={today}
              onChange={(event) => setDate(event.target.value)}
              required
              aria-invalid={tried && dateWrong ? true : undefined}
              aria-describedby={tried && dateWrong ? `${formId}-date-error` : undefined}
              className={FIELD}
            />
            {tried && dateWrong ? <p id={`${formId}-date-error`} className={FIELD_ERROR}>{t("receptionist.errBookingDate")}</p> : null}
          </div>
          <div>
            <label htmlFor={`${formId}-time`} className={LABEL}>{t("receptionist.startTime")}</label>
            <input
              id={`${formId}-time`}
              name="start_time"
              type="time"
              value={time}
              onChange={(event) => setTime(event.target.value)}
              required
              aria-invalid={tried && timeWrong ? true : undefined}
              aria-describedby={tried && timeWrong ? `${formId}-time-error` : undefined}
              className={FIELD}
            />
            {tried && timeWrong ? <p id={`${formId}-time-error`} className={FIELD_ERROR}>{t("receptionist.errBookingTime")}</p> : null}
          </div>
        </div>
        <ProviderSelect
          id={`${formId}-doctor`}
          value={doctorId}
          onChange={setDoctorId}
          roster={roster}
          options={options}
          departmentChosen
        />
      </form>
    </Modal>
  );
}
