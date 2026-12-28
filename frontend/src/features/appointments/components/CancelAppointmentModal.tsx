"use client";

import { useId, useState, type FormEvent } from "react";

import { Modal } from "@/components/ui/Modal";
import { getUserFacingError } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { updateAppointment } from "../api";
import type { Appointment, AppointmentUpdate } from "../types";
import { useGuardedWrites } from "../useGuardedWrites";
import { ERROR_BOX, FIELD, LABEL, SECONDARY_BUTTON } from "./dialogStyles";

/** Cancels an appointment with the reason the record keeps. Mounted only while open. */
export function CancelAppointmentModal({ appointment, onClose, onCancelled }: {
  appointment: Appointment;
  onClose: () => void;
  onCancelled: () => void;
}) {
  const { t, locale } = useLocale();
  const formId = useId();
  const { run, isBusy } = useGuardedWrites();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const busy = isBusy("cancel");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!reason.trim()) return;
    setError(null);
    const payload: AppointmentUpdate = { status: "cancelled", cancellation_reason: reason.trim() };
    try {
      if (await run("cancel", payload, (key) => updateAppointment(appointment.id, payload, key))) onCancelled();
    } catch (failure) {
      setError(getUserFacingError(failure, t("receptionist.errCancelAppointment")));
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t("receptionist.cancelAppointmentTitle")}
      disableClose={busy}
      actions={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={SECONDARY_BUTTON}>{t("receptionist.keepAppointment")}</button>
          <button
            type="submit"
            form={formId}
            disabled={busy || !reason.trim()}
            className="h-10 rounded-md bg-danger px-4 text-sm font-medium text-white hover:bg-danger/90 disabled:opacity-50"
          >
            {busy ? t("common.loading") : t("receptionist.cancelAppointmentTitle")}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {appointment.patient_name || t("receptionist.unknownPatient")} · {formatDate(appointment.appointment_date, locale)}, {appointment.start_time}
        </p>
        {error ? <p role="alert" className={ERROR_BOX}>{error}</p> : null}
        <div>
          <label htmlFor={`${formId}-reason`} className={LABEL}>{t("receptionist.cancelReasonLabel")}</label>
          <textarea
            id={`${formId}-reason`}
            name="cancellation_reason"
            rows={2}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            className={`${FIELD} h-auto py-2`}
          />
        </div>
      </form>
    </Modal>
  );
}
