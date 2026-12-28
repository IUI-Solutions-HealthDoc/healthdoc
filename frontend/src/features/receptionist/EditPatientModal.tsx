"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { Modal } from "@/components/ui/Modal";
import { PatientAvatar } from "@/components/ui/PatientAvatar";
import { toast } from "@/components/ui/toast";
import { ApiError, newIdempotencyKey } from "@/lib/api";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { localToday } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";
import { useRetryKey } from "@/lib/useRetryKey";

import { deletePatientPhoto, getPatientRecord, updatePatientDemographics, uploadPatientPhoto } from "./api";
import { BIRTH_INPUT, BirthField } from "./BirthField";
import {
  INDIAN_STATES,
  PHOTO_MIME_TYPES,
  deriveAgeFromDob,
  digitsOnly,
  isValidPatientName,
  isValidPincodeInput,
  normaliseIndianMobileInput,
} from "./patientValidation";
import { RELATIONSHIPS, relationshipLabel } from "./relationships";
import type { PatientCreate, PatientRecord } from "./types";

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const ADULT_AGE_YEARS = 18;
const FIELDS = [
  "full_name", "sex", "dob", "age_years", "mobile", "guardian_name", "guardian_relationship",
  "address_line", "village_town", "district", "state_code", "pincode",
] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;

const noSubscription = () => () => {};
const noServerDate = () => undefined;

function valuesOf(record: PatientRecord): Values {
  return Object.fromEntries(FIELDS.map((field) => [field, record[field] === null || record[field] === undefined ? "" : String(record[field])])) as Values;
}

/**
 * Correct a patient's details or photo at the desk (FUNC-06).
 *
 * Only what the desk changed is sent, with the version it was read at. If
 * someone else saved first, their version is loaded underneath and the desk's
 * own changes stay on screen to look at again.
 */
export function EditPatientModal({ patientId, onClose, onSaved }: {
  patientId: string;
  onClose: () => void;
  onSaved: (patient: PatientRecord) => void;
}) {
  const { t, locale, localizeField } = useLocale();
  const formId = useId().replace(/:/g, "");
  const [record, setRecord] = useState<PatientRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [edits, setEdits] = useState<Partial<Values>>({});
  const [birthMode, setBirthMode] = useState<"dob" | "age">("dob");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const today = useSyncExternalStore(noSubscription, localToday, noServerDate);
  const saveKey = useRetryKey();
  const photoAttempt = useRef<{ file: File | null; key: string } | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    getPatientRecord(patientId).then(
      (found) => {
        if (!live) return;
        setRecord(found);
        setBirthMode(found.dob ? "dob" : "age");
      },
      (reasonFailed: unknown) => {
        if (live) setLoadError(reasonFailed instanceof ApiError ? reasonFailed.message : "");
      },
    );
    return () => { live = false; };
  }, [patientId]);

  const stored = record ? valuesOf(record) : null;
  const values = stored ? { ...stored, ...edits } : null;
  const birthField = birthMode === "dob" ? "dob" : "age_years";

  function set(field: Field, value: string) {
    setEdits((current) => ({ ...current, [field]: value }));
  }

  const changed = stored
    ? FIELDS.filter((field) => {
      // The box that is not showing is not a change the desk made.
      if ((field === "dob" || field === "age_years") && field !== birthField) return false;
      return edits[field] !== undefined && edits[field]!.trim() !== stored[field];
    })
    : [];

  const age = !values ? null
    : birthMode === "dob" ? (values.dob ? deriveAgeFromDob(values.dob)?.years ?? null : null)
      : /^\d{1,3}$/.test(values.age_years) ? Number(values.age_years) : null;
  const problems: Partial<Record<Field, string>> = {};
  if (values) {
    if (!isValidPatientName(values.full_name)) problems.full_name = t("patient.hintName");
    if (age === null || age > 130 || (birthMode === "dob" && today && values.dob > today)) {
      problems[birthField] = t(birthMode === "dob" ? "receptionist.edit.hintDob" : "patient.hintAge");
    }
    if (values.mobile && !normaliseIndianMobileInput(values.mobile)) problems.mobile = t("patient.hintMobile");
    if (values.guardian_name && !isValidPatientName(values.guardian_name)) problems.guardian_name = t("patient.hintName");
    const guardianTouched = changed.some((field) => field === "guardian_name" || field === "guardian_relationship" || field === birthField);
    if (guardianTouched && age !== null && age < ADULT_AGE_YEARS && !values.guardian_name.trim()) {
      problems.guardian_name = t("receptionist.ui.aPatientUnder18NeedsA");
    }
    if (values.guardian_name.trim() && !values.guardian_relationship) {
      problems.guardian_relationship = t("receptionist.ui.chooseHowTheGuardianIsRelated");
    }
    if (values.pincode && !isValidPincodeInput(values.pincode)) problems.pincode = t("receptionist.errPincode");
  }
  // An old record may hold a value that today's rules refuse; it only stands in
  // the way once the desk touches that field.
  const blocking = changed.filter((field) => problems[field]);
  if (problems.guardian_name && !blocking.includes("guardian_name")
    && changed.some((field) => field === "guardian_relationship" || field === birthField)) blocking.push("guardian_name");
  if (problems.guardian_relationship && changed.includes("guardian_name")) blocking.push("guardian_relationship");
  const canSave = changed.length > 0 && blocking.length === 0 && !busy;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!record || !values || !canSave) return;
    const payload: Partial<PatientCreate> & { reason?: string } = Object.fromEntries(changed.map((field) => {
      const value = values[field].trim();
      if (field === "age_years") return [field, Number(value)];
      if (field === "mobile") return [field, value ? normaliseIndianMobileInput(value) : null];
      return [field, value || null];
    }));
    if (reason.trim()) payload.reason = reason.trim();
    setBusy(true);
    setError(null);
    try {
      const saved = await updatePatientDemographics(
        record.id, payload, record.row_version, saveKey.keyFor({ payload, version: record.row_version }),
      );
      saveKey.saved();
      toast.success(t("receptionist.edit.saved"));
      onSaved(saved);
      onClose();
    } catch (failed) {
      if (failed instanceof ApiError && apiErrorCode(failed.payload) === "stale_write") {
        const current = (failed.payload as { current?: PatientRecord } | undefined)?.current;
        if (current) setRecord(current);
        setError(t("receptionist.edit.stale"));
      } else {
        setError(failed instanceof ApiError ? failed.message : t("receptionist.edit.failed"));
      }
    } finally {
      setBusy(false);
    }
  }

  /** `file` null removes the photo. A repeated press sends the same key. */
  async function changePhoto(file: File | null) {
    if (!record) return;
    if (file && !PHOTO_MIME_TYPES.includes(file.type)) return setError(t("receptionist.photoTypeInvalid"));
    if (file && file.size > MAX_PHOTO_BYTES) return setError(t("receptionist.photoTooLarge"));
    if (!photoAttempt.current || photoAttempt.current.file !== file) {
      photoAttempt.current = { file, key: newIdempotencyKey() };
    }
    setBusy(true);
    setError(null);
    try {
      const photoId = file
        ? (await uploadPatientPhoto(record.id, file, photoAttempt.current.key)).photo_file_id
        : (await deletePatientPhoto(record.id, photoAttempt.current.key), null);
      photoAttempt.current = null;
      const updated = { ...record, photo_file_id: photoId };
      setRecord(updated);
      onSaved(updated);
      toast.success(t(file ? "receptionist.edit.photoSaved" : "receptionist.edit.photoRemoved"));
    } catch (failed) {
      setError(failed instanceof ApiError ? failed.message : t("receptionist.edit.photoFailed"));
    } finally {
      setBusy(false);
    }
  }

  const control = (field: Field, invalidClass = true) => ({
    id: `${formId}-${field}`,
    name: field,
    autoComplete: "off",
    disabled: busy,
    value: values?.[field] ?? "",
    "aria-invalid": Boolean(problems[field]),
    "aria-describedby": problems[field] ? `${formId}-${field}-error` : undefined,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      set(field, field === "pincode" ? digitsOnly(event.target.value) : event.target.value),
    ...(invalidClass ? {
      className: `h-10 w-full min-w-0 rounded-md border bg-card px-3 ${problems[field] ? "border-danger" : "border-border"}`,
    } : {}),
  });
  const row = (field: Field, label: string, input: ReactNode, wide = false) => (
    <div className={`min-w-0 space-y-1 text-sm ${wide ? "sm:col-span-2" : ""}`}>
      <label htmlFor={`${formId}-${field}`} className="block text-muted-foreground">{label}</label>
      {input}
      {problems[field] ? <p id={`${formId}-${field}-error`} className="text-xs text-danger">{problems[field]}</p> : null}
    </div>
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="form"
      keepOnOutsideClick
      disableClose={busy}
      title={t("receptionist.edit.title")}
      actions={
        <div className="flex w-full flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="h-10 rounded-md border border-border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            form={formId}
            disabled={!canSave}
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy ? t("forms.saving") : t("receptionist.edit.save")}
          </button>
        </div>
      }
    >
      {loadError !== null ? (
        <p role="alert" className="text-sm text-danger">{loadError || t("receptionist.edit.loadFailed")}</p>
      ) : !record || !values ? (
        <p role="status" className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : (
        <form id={formId} onSubmit={save} noValidate className="space-y-5">
          <div className="flex flex-wrap items-center gap-4">
            <PatientAvatar patientId={record.id} photoFileId={record.photo_file_id} name={record.full_name} size="lg" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{record.full_name}</p>
              <p className="font-mono text-sm text-muted-foreground">{record.uhid ?? record.thid}</p>
            </div>
            <input
              ref={photoInput}
              type="file"
              name="photo"
              accept={PHOTO_MIME_TYPES.join(",")}
              aria-label={t("receptionist.edit.photoChoose")}
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void changePhoto(file);
              }}
            />
            <button type="button" disabled={busy} onClick={() => photoInput.current?.click()} className="h-9 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50">
              {t(record.photo_file_id ? "receptionist.edit.photoReplace" : "receptionist.edit.photoAdd")}
            </button>
            {record.photo_file_id ? (
              <button type="button" disabled={busy} onClick={() => void changePhoto(null)} className="h-9 rounded-md border border-danger/40 px-3 text-sm font-medium text-danger hover:bg-danger/10 disabled:opacity-50">
                {t("receptionist.photoRemove")}
              </button>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {row("full_name", `${t("field.fullName")} *`, <input {...control("full_name")} />, true)}
            {row("sex", `${t("field.sex")} *`, (
              <select {...control("sex")}>
                {["male", "female", "other", ...(values.sex === "unknown" ? ["unknown"] : [])].map((value) => (
                  <option key={value} value={value}>{sexLabel(t, value)}</option>
                ))}
              </select>
            ))}
            {row(birthField, `${t("patient.fieldBirth")} *`, (
              <BirthField mode={birthMode} onMode={setBirthMode} invalid={Boolean(problems[birthField])} disabled={busy}>
                {birthMode === "dob"
                  ? <input {...control("dob", false)} type="date" max={today} className={BIRTH_INPUT} />
                  : <input {...control("age_years", false)} inputMode="numeric" maxLength={3} className={BIRTH_INPUT} />}
              </BirthField>
            ))}
            {row("mobile", t("field.mobile"), <input {...control("mobile")} inputMode="tel" maxLength={18} placeholder={t("patient.mobilePlaceholder")} />, true)}
            {row("guardian_name", t("field.guardianName"), <input {...control("guardian_name")} />)}
            {row("guardian_relationship", t("field.guardianRelationship"), (
              <select {...control("guardian_relationship")}>
                <option value="">{t("receptionist.ui.selectRelationship")}</option>
                {[...RELATIONSHIPS, ...(values.guardian_relationship && !(RELATIONSHIPS as readonly string[]).includes(values.guardian_relationship) ? [values.guardian_relationship] : [])].map((value) => (
                  <option key={value} value={value}>{relationshipLabel(t, value)}</option>
                ))}
              </select>
            ))}
            {row("address_line", t("field.address"), <input {...control("address_line")} maxLength={300} />, true)}
            {row("village_town", t("field.villageTown"), <input {...control("village_town")} maxLength={100} />)}
            {row("district", t("field.district"), <input {...control("district")} maxLength={100} />)}
            {row("state_code", t("field.state"), (
              <select {...control("state_code")}>
                <option value="">{t("receptionist.selectState")}</option>
                {INDIAN_STATES.map((state) => (
                  <option key={state.code} value={state.code}>{localizeField(state.name, state.name_hi)}</option>
                ))}
              </select>
            ))}
            {row("pincode", t("field.pincode"), <input {...control("pincode")} inputMode="numeric" maxLength={6} />)}
            <div className="min-w-0 space-y-1 text-sm sm:col-span-2">
              <label htmlFor={`${formId}-reason`} className="block text-muted-foreground">{t("receptionist.edit.reason")}</label>
              <input
                id={`${formId}-reason`}
                name="reason"
                autoComplete="off"
                maxLength={500}
                disabled={busy}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder={t("receptionist.edit.reasonPlaceholder")}
                className="h-10 w-full rounded-md border border-border bg-card px-3"
              />
            </div>
          </div>
          {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
          <p className="text-xs text-muted-foreground" lang={locale}>{t("receptionist.edit.note")}</p>
        </form>
      )}
    </Modal>
  );
}
