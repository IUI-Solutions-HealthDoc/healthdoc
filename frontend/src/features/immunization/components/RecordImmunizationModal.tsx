"use client";

import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { localDateTimeNow } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { useClinicalWrite } from "@/lib/useClinicalWrite";

import { recordImmunization } from "../api";
import { ROUTES, routeLabel, SITES, siteLabel } from "../labels";
import type { Vaccine } from "../types";

interface RecordImmunizationModalProps {
  isOpen: boolean;
  onClose: () => void;
  patientId: string;
  catalogue: Vaccine[];
  /** Codes due or overdue for this patient, offered first. */
  dueCodes?: string[];
  initialVaccineCode?: string;
  initialDoseNumber?: number;
  onSuccess: () => void;
}

type Field = "vaccine" | "administered" | "batch" | "expiry";

const INPUT =
  "h-10 w-full rounded-md border bg-background px-3 text-sm disabled:cursor-not-allowed disabled:bg-muted";

function FormField({
  id,
  label,
  required,
  error,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">
        {label} {required && <span className="text-danger">*</span>}
      </label>
      {children}
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export function RecordImmunizationModal({
  isOpen,
  onClose,
  patientId,
  catalogue,
  dueCodes = [],
  initialVaccineCode,
  initialDoseNumber,
  onSuccess,
}: RecordImmunizationModalProps) {
  const { t } = useLocale();
  // Nothing is chosen until the nurse chooses it, or came from a due vaccine:
  // the list used to open on its first entry, BCG, for a 30-year-old.
  const initialVaccine = initialVaccineCode
    ? catalogue.find((v) => v.code.toUpperCase() === initialVaccineCode.toUpperCase())
    : undefined;
  const [vaccineId, setVaccineId] = useState(initialVaccine?.id ?? "");
  const [doseNumber, setDoseNumber] = useState(initialDoseNumber ?? 1);
  const [administeredAt, setAdministeredAt] = useState(() => localDateTimeNow());
  const [batchNumber, setBatchNumber] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [manufacturer, setManufacturer] = useState("");
  const [site, setSite] = useState(initialVaccine?.site ?? "");
  const [route, setRoute] = useState(initialVaccine?.route ?? "");
  const [adverseReaction, setAdverseReaction] = useState("");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const write = useClinicalWrite();

  if (!isOpen) return null;

  const isDue = (vaccine: Vaccine) => dueCodes.some((code) => code.toUpperCase() === vaccine.code.toUpperCase());
  const due = catalogue.filter(isDue);
  const others = catalogue.filter((vaccine) => !isDue(vaccine));
  const locked = isSubmitting || write.retryPending;

  const chooseVaccine = (id: string) => {
    setVaccineId(id);
    const vaccine = catalogue.find((item) => item.id === id);
    setDoseNumber(1);
    setRoute(vaccine?.route ?? "");
    setSite(vaccine?.site ?? "");
  };

  function problems(): Partial<Record<Field, string>> {
    const found: Partial<Record<Field, string>> = {};
    if (!catalogue.some((v) => v.id === vaccineId)) found.vaccine = t("immunization.record.errSelectVaccine");
    if (!administeredAt) found.administered = t("immunization.record.errAdministered");
    else if (new Date(administeredAt).getTime() > Date.now()) found.administered = t("immunization.record.errFuture");
    if (!batchNumber.trim()) found.batch = t("immunization.record.errBatch");
    if (!expiryDate) found.expiry = t("immunization.record.errExpiryMissing");
    else if (expiryDate < administeredAt.slice(0, 10)) found.expiry = t("immunization.record.errExpiry");
    return found;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || !write.isCurrent()) return;
    setError(null);
    const found = problems();
    setFieldErrors(found);
    if (Object.keys(found).length > 0) return;

    try {
      setIsSubmitting(true);
      await write.run(
        {
          patient_id: patientId,
          vaccine_code: catalogue.find((v) => v.id === vaccineId)!.code,
          dose_number: doseNumber,
          administered_at: new Date(administeredAt).toISOString(),
          batch_number: batchNumber.trim(),
          expiry_date: expiryDate,
          manufacturer: manufacturer.trim() || null,
          site: site || null,
          route: route || null,
          adverse_reaction: adverseReaction.trim() || null,
        },
        recordImmunization,
      );
      if (!write.isCurrent()) return;
      onSuccess();
      onClose();
    } catch (err: unknown) {
      if (write.isCurrent()) setError(err instanceof Error ? err.message : t("immunization.record.errFailed"));
    } finally {
      if (write.isCurrent()) setIsSubmitting(false);
    }
  };

  const border = (field: Field) => (fieldErrors[field] ? "border-danger" : "border-input");
  const invalid = (field: Field, id: string) => ({
    "aria-invalid": Boolean(fieldErrors[field]),
    "aria-describedby": fieldErrors[field] ? `${id}-error` : undefined,
  });
  const option = (vaccine: Vaccine) => (
    <option key={vaccine.id} value={vaccine.id}>
      {vaccine.name}
    </option>
  );
  // A catalogue entry may carry a route or site that is not in the list; keep it choosable.
  const withCurrent = (known: readonly string[], current: string) =>
    current && !known.includes(current) ? [...known, current] : known;

  return (
    <Modal
      open
      onClose={onClose}
      title={t("immunization.record.title")}
      size="form"
      keepOnOutsideClick
      disableClose={locked}
      actions={
        <>
          <Button onClick={onClose} disabled={locked}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="record-dose" variant="contained" loading={isSubmitting}>
            {write.retryPending ? t("forms.renderer.retrySave") : t("immunization.record.saveRecord")}
          </Button>
        </>
      }
    >
      <form id="record-dose" noValidate onSubmit={handleSubmit}>
        {error && (
          <p role="alert" className="mb-4 rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger">
            {error}
          </p>
        )}
        <fieldset disabled={locked} className="space-y-4">
          <FormField id="dose-vaccine" label={t("immunization.record.vaccine")} required error={fieldErrors.vaccine}>
            <select
              id="dose-vaccine"
              value={vaccineId}
              onChange={(e) => chooseVaccine(e.target.value)}
              className={`${INPUT} ${border("vaccine")}`}
              {...invalid("vaccine", "dose-vaccine")}
            >
              <option value="">{t("immunization.record.chooseVaccine")}</option>
              {due.length > 0 ? (
                <>
                  <optgroup label={t("immunization.record.dueForPatient")}>{due.map(option)}</optgroup>
                  <optgroup label={t("immunization.record.otherVaccines")}>{others.map(option)}</optgroup>
                </>
              ) : (
                others.map(option)
              )}
            </select>
          </FormField>

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField id="dose-number" label={t("immunization.record.doseNumber")} required>
              <input
                id="dose-number"
                type="number"
                min="1"
                max="10"
                value={doseNumber}
                onChange={(e) => setDoseNumber(parseInt(e.target.value) || 1)}
                className={`${INPUT} border-input`}
              />
            </FormField>
            <FormField
              id="dose-administered"
              label={t("immunization.record.dateAdministered")}
              required
              error={fieldErrors.administered}
            >
              <input
                id="dose-administered"
                type="datetime-local"
                value={administeredAt}
                max={localDateTimeNow()}
                onChange={(e) => setAdministeredAt(e.target.value)}
                className={`${INPUT} ${border("administered")}`}
                {...invalid("administered", "dose-administered")}
              />
            </FormField>
            <FormField id="dose-batch" label={t("immunization.record.batchLot")} required error={fieldErrors.batch}>
              <input
                id="dose-batch"
                type="text"
                maxLength={50}
                placeholder={t("immunization.record.batchPlaceholder")}
                value={batchNumber}
                onChange={(e) => setBatchNumber(e.target.value)}
                className={`${INPUT} ${border("batch")}`}
                {...invalid("batch", "dose-batch")}
              />
            </FormField>
            <FormField id="dose-expiry" label={t("immunization.record.expiryDate")} required error={fieldErrors.expiry}>
              <input
                id="dose-expiry"
                type="date"
                value={expiryDate}
                onChange={(e) => setExpiryDate(e.target.value)}
                className={`${INPUT} ${border("expiry")}`}
                {...invalid("expiry", "dose-expiry")}
              />
            </FormField>
            <FormField id="dose-route" label={t("immunization.record.route")}>
              <select
                id="dose-route"
                value={route}
                onChange={(e) => setRoute(e.target.value)}
                className={`${INPUT} border-input`}
              >
                <option value="">{t("immunization.record.notStated")}</option>
                {withCurrent(ROUTES, route).map((code) => (
                  <option key={code} value={code}>
                    {routeLabel(code, t)}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField id="dose-site" label={t("immunization.record.anatomicalSite")}>
              <select
                id="dose-site"
                value={site}
                onChange={(e) => setSite(e.target.value)}
                className={`${INPUT} border-input`}
              >
                <option value="">{t("immunization.record.notStated")}</option>
                {withCurrent(SITES, site).map((code) => (
                  <option key={code} value={code}>
                    {siteLabel(code, t)}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <FormField id="dose-manufacturer" label={t("immunization.record.manufacturer")}>
            <input
              id="dose-manufacturer"
              type="text"
              maxLength={100}
              placeholder={t("immunization.record.manufacturerPlaceholder")}
              value={manufacturer}
              onChange={(e) => setManufacturer(e.target.value)}
              className={`${INPUT} border-input`}
            />
          </FormField>

          <FormField id="dose-reaction" label={t("immunization.record.adverseReactions")}>
            <textarea
              id="dose-reaction"
              rows={2}
              placeholder={t("immunization.record.adversePlaceholder")}
              value={adverseReaction}
              onChange={(e) => setAdverseReaction(e.target.value)}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            />
          </FormField>
        </fieldset>
      </form>
    </Modal>
  );
}
