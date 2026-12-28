"use client";

import Link from "next/link";
import { useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, Printer } from "lucide-react";

import { ApiError, newIdempotencyKey } from "@/lib/api";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { sexLabel } from "@/lib/sex-label";
import { localToday } from "@/lib/dates";
import { useLocale, translate, type MessageKey } from "@/lib/i18n";
import { Modal } from "@/components/ui/Modal";
import { PatientAvatar } from "@/components/ui/PatientAvatar";

import { linkRegisteredAbha, registerPatient, uploadPatientPhoto } from "./api";
import { AbhaIdentityPanel } from "./AbhaIdentityPanel";
import { AbhaRegistrationStart } from "./AbhaRegistrationStart";
import { BIRTH_INPUT, BirthField } from "./BirthField";
import { StartVisit } from "./StartVisit";
import { PatientCardModal } from "./PatientCardModal";
import { ageAndBirth } from "./ageText";
import type { AbhaIdentityLinked, AbhaRegistrationOffer, Patient, PatientCreate, PatientSearchResult } from "./types";
import {
  INDIAN_STATES,
  PHOTO_MIME_TYPES,
  deriveAgeFromDob,
  digitsOnly,
  isValidAbhaInput,
  isValidPatientName,
  isValidPincodeInput,
  isValidStateCode,
  normaliseIndianMobileInput,
  stateName,
} from "./patientValidation";
import { RELATIONSHIPS, relationshipLabel } from "./relationships";

const SEXES = ["male", "female", "other"] as const;
const SEX_LABEL_KEYS = {
  male: "common.sexMale",
  female: "common.sexFemale",
  other: "common.sexOther",
} as const;
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;

type AgeMode = "dob" | "age";
const ADULT_AGE_YEARS = 18;

interface DuplicateCandidate {
  patient_id: string;
  uhid: string | null;
  full_name: string;
  age_years: number | null;
  dob: string | null;
}

/**
 * The candidates sit on the refusal's detail. ApiError.payload IS that detail
 * (lib/api unwraps the envelope), and this read `payload.detail.candidates`,
 * found nothing and showed nothing: a silent 409 (QA, 15 Dec 2026). Accept
 * either shape rather than depend on which layer unwrapped it.
 */
export function duplicateCandidates(payload: unknown): DuplicateCandidate[] {
  const seen = new Set<unknown>();
  let node: unknown = payload;
  while (node && typeof node === "object" && !seen.has(node)) {
    seen.add(node);
    const value = node as { candidates?: unknown; detail?: unknown; message?: unknown };
    if (Array.isArray(value.candidates)) return value.candidates as DuplicateCandidate[];
    node = value.detail ?? (typeof value.message === "object" ? value.message : undefined);
  }
  return [];
}
type PhotoStatus = "idle" | "uploading" | "failed";
type AbhaLinkState =
  | { status: "none" | "linking" }
  | { status: "linked"; result: AbhaIdentityLinked }
  | { status: "failed"; message: string; canRetry: boolean };

interface RegistrationFormProps {
  /** Whether the form's dialog is showing. What was typed is kept while it is not. */
  open: boolean;
  onClose: () => void;
  /** To the choice of how to register. */
  onBack: () => void;
  /** The desk chose to start with the patient's ABHA. */
  startWithAbha?: boolean;
  onRegistered?: (p: Patient) => void;
  /** The next patient. The page mounts a new form, so nothing of this one is reused. */
  onAnother: () => void;
  /** The ABHA belongs to someone who already has a chart here. */
  onExisting: (patient: PatientSearchResult, linkedAbha: AbhaIdentityLinked | null) => void;
}

const noSubscription = () => () => {};
const noServerDate = () => undefined;

/**
 * The new-patient form in its dialog, and after it is saved the patient's
 * number, ABHA and visit on the page itself. One component holds both, because
 * the photo and ABHA steps go on after the dialog has closed.
 */
export function RegistrationForm({
  open, onClose, onBack, startWithAbha = false, onRegistered, onAnother, onExisting,
}: RegistrationFormProps) {
  const { t, locale, localizeField } = useLocale();
  const formId = useId().replace(/:/g, "");
  const [fullName, setFullName] = useState("");
  const [sex, setSex] = useState<PatientCreate["sex"] | "">("");
  const [ageMode, setAgeMode] = useState<AgeMode>("dob");
  const [dob, setDob] = useState("");
  const [ageYears, setAgeYears] = useState("");
  const [mobile, setMobile] = useState("");
  const [abha, setAbha] = useState("");
  // VRFY_ABHA_306: an ABHA the patient proved before being registered. It fills
  // the form now and is linked to the chart once there is one.
  const [abhaOffer, setAbhaOffer] = useState<AbhaRegistrationOffer | null>(null);
  const [abhaReview, setAbhaReview] = useState<AbhaRegistrationOffer | null>(null);
  const [abhaLink, setAbhaLink] = useState<AbhaLinkState>({ status: "none" });
  const abhaLinkKey = useRef("");

  // Demographics & Address (HD-06, HD-07)
  const [showAddressDetails, setShowAddressDetails] = useState(false);
  const [guardianName, setGuardianName] = useState("");
  const [guardianRelationship, setGuardianRelationship] = useState("");
  const [addressLine, setAddressLine] = useState("");
  const [villageTown, setVillageTown] = useState("");
  const [district, setDistrict] = useState("");
  const [stateCode, setStateCode] = useState("");
  const [pincode, setPincode] = useState("");

  // Patient Photo (HD-08)
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [photoStatus, setPhotoStatus] = useState<PhotoStatus>("idle");
  // One key per patient and file, kept across Retry so a resend after a lost
  // response replays the stored photo instead of uploading a second copy.
  const photoAttempt = useRef<{ patientId: string; file: File; key: string } | null>(null);
  // Read on the client only: the server renders in UTC and would disagree
  // with the browser's date for five and a half hours every night.
  const today = useSyncExternalStore(noSubscription, localToday, noServerDate);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [registered, setRegistered] = useState<Patient | null>(null);
  const [showCardModal, setShowCardModal] = useState(false);
  // The server's possible-duplicate answer: the records that look like this
  // person. Registering anyway needs an explicit "different person".
  const [duplicates, setDuplicates] = useState<DuplicateCandidate[]>([]);
  const [duplicateRefused, setDuplicateRefused] = useState(false);

  /**
   * Generated once when the form mounts, not per submit.
   *
   * That is what makes the retry safe: a double-click, or a network drop after
   * the server has committed, replays the stored response and returns the same
   * patient with the same UHID. A key generated per submit would defeat the
   * whole mechanism and hand the second click a second chart.
   */
  const idempotencyKey = useRef<string>("");
  if (!idempotencyKey.current) idempotencyKey.current = newIdempotencyKey();

  // `locale` because the age is worded in it.
  const derivedAge = useMemo(
    () => (ageMode === "dob" && dob ? deriveAgeFromDob(dob, new Date(), locale) : null),
    [ageMode, dob, locale],
  );

  const ageProvided = ageMode === "dob" ? dob !== "" : ageYears !== "";
  const fullNameValid = isValidPatientName(fullName);
  const normalisedMobile = normaliseIndianMobileInput(mobile);
  const mobileValid = !mobile.trim() || normalisedMobile !== null;
  const abhaValid = !abha.trim() || isValidAbhaInput(abha);
  const ageValid =
    ageMode === "dob"
      ? Boolean(dob && (!today || dob <= today))
      : Boolean(ageYears && Number.isInteger(Number(ageYears)) && Number(ageYears) >= 0 && Number(ageYears) <= 130);
  const pincodeValid = !pincode.trim() || isValidPincodeInput(pincode);
  const stateValid = !stateCode || isValidStateCode(stateCode);
  const ageError = !ageProvided || ageValid
    ? null
    : ageMode === "dob"
      ? translate("receptionist.msg.dateOfBirthCannotBeIn")
      : translate("receptionist.msg.enterAnAgeInWholeYears");
  const ageInYears = ageMode === "dob" ? derivedAge?.years ?? null : ageValid ? Number(ageYears) : null;
  const isMinor = ageInYears !== null && ageInYears < ADULT_AGE_YEARS;
  const guardianNameValid = !guardianName.trim() || isValidPatientName(guardianName);
  const guardianMissing = isMinor && !guardianName.trim();
  const relationshipMissing = Boolean(guardianName.trim()) && !guardianRelationship;
  // What still stops Register, in words: a greyed-out button alone left the
  // desk guessing (QA 10 Oct 2026).
  const blockerKeys: (MessageKey | false)[] = [
    !fullNameValid && "receptionist.needs.fullName",
    sex === "" && "receptionist.needs.sex",
    (!ageProvided || !ageValid) && (ageMode === "dob" ? "receptionist.needs.dob" : "receptionist.needs.age"),
    !mobileValid && "receptionist.needs.mobile",
    !abhaValid && "receptionist.needs.abha",
    !guardianNameValid && "receptionist.needs.guardianName",
    guardianMissing && "receptionist.needs.guardian",
    relationshipMissing && "receptionist.needs.guardianRelationship",
    !pincodeValid && "receptionist.needs.pincode",
    !stateValid && "receptionist.needs.state",
  ];
  const blockers = blockerKeys.filter((key): key is MessageKey => Boolean(key)).map((key) => t(key));
  const canSubmit = blockers.length === 0 && !busy;
  // What the ABHA proved is not the desk's to change (VRFY_ABHA_306). A name this
  // hospital cannot store has to be, or nobody could register the patient.
  const locked = {
    name: Boolean(abhaOffer?.name) && isValidPatientName(abhaOffer?.name ?? ""),
    sex: Boolean(abhaOffer?.sex),
    birth: Boolean(abhaOffer?.date_of_birth || abhaOffer?.year_of_birth),
    abha: Boolean(abhaOffer),
  };
  const inputClass = (invalid: boolean) =>
    `h-10 w-full min-w-0 rounded-md border bg-card px-3 disabled:bg-muted disabled:text-muted-foreground ${invalid ? "border-danger" : "border-border"}`;

  const handlePhotoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (!PHOTO_MIME_TYPES.includes(file.type)) {
        setError(t("receptionist.photoTypeInvalid"));
        e.target.value = "";
        return;
      }
      if (file.size > MAX_PHOTO_BYTES) {
        setError(t("receptionist.photoTooLarge"));
        e.target.value = "";
        return;
      }
      setError(null);
      if (photoPreview) URL.revokeObjectURL(photoPreview);
      setPhotoFile(file);
      const previewUrl = URL.createObjectURL(file);
      setPhotoPreview(previewUrl);
    }
  };

  const handleClearPhoto = () => {
    setPhotoFile(null);
    if (photoPreview) {
      URL.revokeObjectURL(photoPreview);
      setPhotoPreview(null);
    }
  };

  async function uploadPhoto(patient: Patient, file: File): Promise<Patient> {
    const attempt = photoAttempt.current;
    if (!attempt || attempt.patientId !== patient.id || attempt.file !== file) {
      photoAttempt.current = { patientId: patient.id, file, key: newIdempotencyKey() };
    }
    setPhotoStatus("uploading");
    try {
      const saved = await uploadPatientPhoto(patient.id, file, photoAttempt.current!.key);
      setPhotoStatus("idle");
      return { ...patient, photo_file_id: saved.photo_file_id };
    } catch {
      // The registration stands; the desk is told and offered a retry.
      setPhotoStatus("failed");
      return patient;
    }
  }

  async function retryPhoto() {
    if (!registered || !photoFile || photoStatus === "uploading") return;
    setRegistered(await uploadPhoto(registered, photoFile));
  }

  function fillFromAbha(offer: AbhaRegistrationOffer) {
    setAbhaOffer(offer);
    setError(null);
    abhaLinkKey.current = newIdempotencyKey();
    if (offer.name) setFullName(offer.name);
    if (offer.sex) setSex(offer.sex);
    if (offer.date_of_birth) {
      setAgeMode("dob");
      setDob(offer.date_of_birth);
      setAgeYears("");
    } else if (offer.year_of_birth) {
      setAgeMode("age");
      setAgeYears(String(new Date().getFullYear() - offer.year_of_birth));
      setDob("");
    }
    setAbha(offer.abha_number ?? "");
    // ABDM masks the mobile in some answers; those are for the desk to ask about.
    if (offer.mobile && normaliseIndianMobileInput(offer.mobile)) setMobile(offer.mobile);
    if (offer.address) setAddressLine(offer.address);
    if (offer.district) setDistrict(offer.district);
    if (offer.state_code) setStateCode(offer.state_code);
    if (offer.pincode) setPincode(offer.pincode);
    setShowAddressDetails(true);
  }

  function clearAbha() {
    setAbhaOffer(null);
    for (const clear of [setFullName, setDob, setAgeYears, setAbha, setMobile, setAddressLine, setDistrict, setStateCode, setPincode]) clear("");
    setSex("");
  }

  async function linkAbha(patient: Patient, offer: AbhaRegistrationOffer) {
    setAbhaLink({ status: "linking" });
    try {
      setAbhaLink({ status: "linked", result: await linkRegisteredAbha(offer.ticket, patient.id, abhaLinkKey.current) });
    } catch (reason) {
      // The registration stands. A refusal will not change on a retry, so the
      // desk verifies again in the panel; a lost answer is sent again as it was.
      const refused = reason instanceof ApiError && reason.code >= 400 && reason.code < 500;
      setAbhaLink({
        status: "failed",
        message: reason instanceof ApiError ? reason.message : translate("receptionist.abha.linkError"),
        canRetry: !refused,
      });
    }
  }

  async function submit(event: React.FormEvent, confirmNotDuplicate = false) {
    event.preventDefault();
    if (!canSubmit || sex === "") {
      setError(translate("receptionist.msg.completeValue", undefined, { value: blockers.join(", ") }));
      return;
    }

    const payload: PatientCreate = {
      full_name: fullName.trim(),
      sex,
      // Exactly one, matching the server's `_dob_or_age_required`. Sending both
      // would let a typed age silently disagree with a date of birth.
      ...(ageMode === "dob"
        ? { dob, age_years: null }
        : { dob: null, age_years: Number(ageYears) }),
      mobile: normalisedMobile,
      abha_number: abha.trim() ? digitsOnly(abha) : null,
      guardian_name: guardianName.trim() || null,
      guardian_relationship: guardianRelationship.trim() || null,
      address_line: addressLine.trim() || null,
      village_town: villageTown.trim() || null,
      district: district.trim() || null,
      state_code: stateCode.trim() || null,
      pincode: pincode.trim() || null,
      ...(confirmNotDuplicate ? { confirm_not_duplicate: true } : {}),
    };

    setBusy(true);
    setError(null);
    setDuplicates([]);
    setDuplicateRefused(false);
    try {
      const patient = await registerPatient(payload, idempotencyKey.current);
      const saved = photoFile ? await uploadPhoto(patient, photoFile) : patient;
      setRegistered(saved);
      onRegistered?.(saved);
      if (abhaOffer) await linkAbha(saved, abhaOffer);
    } catch (reason) {
      const code = reason instanceof ApiError ? apiErrorCode(reason.payload) : undefined;
      if (code === "possible_duplicate" || code === "duplicate_abha") {
        // A refusal before anything was written: the next attempt is a new
        // request and gets its own key.
        idempotencyKey.current = newIdempotencyKey();
      }
      if (code === "possible_duplicate") {
        // Never return silently: with no candidate list the warning still
        // shows, with the server's own explanation.
        setDuplicates(duplicateCandidates((reason as ApiError).payload));
        setDuplicateRefused(true);
        return;
      }
      setError(
        reason instanceof ApiError
          ? reason.message
          : translate("receptionist.msg.registrationFailedDoNotRetryFrom"),
      );
    } finally {
      setBusy(false);
    }
  }

  if (registered) {
    return (
      <div className="space-y-6">
        <div className="surface-card flex flex-col items-center space-y-3 p-8 text-center">
          <PatientAvatar
            patientId={registered.id}
            photoFileId={registered.photo_file_id}
            photoUrl={photoPreview}
            name={registered.full_name}
            size="xl"
          />
          <p className="text-sm text-muted-foreground">{t("receptionist.ui.registeredPatient")}</p>
          <p className="font-mono text-3xl font-bold">{registered.uhid ?? registered.thid}</p>
          <p className="text-xl font-medium">{registered.full_name}</p>
          {photoStatus === "uploading" ? (
            <p role="status" className="text-xs text-muted-foreground">{t("receptionist.photoUploading")}</p>
          ) : null}
          {photoStatus === "failed" ? (
            <div role="alert" className="flex flex-wrap items-center justify-center gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span>{t("receptionist.photoUploadFailed")}</span>
              <button
                type="button"
                onClick={() => void retryPhoto()}
                className="rounded-md border border-amber-400 bg-white px-3 py-1 text-xs font-semibold hover:bg-amber-100"
              >
                {t("receptionist.retryPhotoUpload")}
              </button>
            </div>
          ) : null}
          <p className="text-sm text-muted-foreground">
            <span>
              {sexLabel(t, registered.sex)}
            </span>
            {ageAndBirth(t, locale, registered)}
          </p>
          {registered.guardian_name && (
            <p className="text-xs text-muted-foreground">{t("nurse.ui.guardian")}{" "}{registered.guardian_name} ({relationshipLabel(t, registered.guardian_relationship)})
            </p>
          )}
          {registered.address_line && (
            <p className="text-xs text-muted-foreground">
              {[registered.address_line, registered.village_town, registered.district, stateName(registered.state_code, locale), registered.pincode]
                .filter(Boolean)
                .join(", ")}
            </p>
          )}

          <div className="pt-2">
            <button
              type="button"
              onClick={() => setShowCardModal(true)}
              className="inline-flex items-center gap-2 rounded-md border border-border bg-card px-4 py-2 text-sm font-semibold hover:bg-muted shadow-sm"
            >
              <Printer size={16} />{t("receptionist.ui.printPatientCard")}</button>
          </div>
        </div>

        {abhaLink.status === "linking" ? (
          <p role="status" className="surface-card p-5 text-sm text-muted-foreground">{t("receptionist.abha.linking")}</p>
        ) : null}
        {abhaLink.status === "failed" && abhaOffer ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <span>{t("receptionist.abha.linkFailed")} {abhaLink.message}</span>
            {abhaLink.canRetry ? (
              <button
                type="button"
                onClick={() => void linkAbha(registered, abhaOffer)}
                className="rounded-md border border-amber-400 bg-white px-3 py-1 text-xs font-semibold hover:bg-amber-100"
              >
                {t("common.retry")}
              </button>
            ) : null}
          </div>
        ) : null}
        {abhaLink.status === "linking" || (abhaLink.status === "failed" && abhaLink.canRetry) ? null : (
          <AbhaIdentityPanel
            key={`abha-${registered.id}`}
            patient={registered}
            linkedAbha={abhaLink.status === "linked" ? abhaLink.result : null}
          />
        )}

        {/* A UHID on its own does nothing for the patient standing at the desk.
            The visit is what starts billing; the token is what gets them seen. */}
        <StartVisit key={`visit-${registered.id}`} patient={registered} />

        <div className="text-center">
          <button
            type="button"
            onClick={onAnother}
            className="text-sm underline"
          >{t("emergency.registerAnother")}</button>
        </div>

        {showCardModal && (
          <PatientCardModal
            open={showCardModal}
            onClose={() => setShowCardModal(false)}
            patient={registered}
          />
        )}
      </div>
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      onBack={onBack}
      size="form"
      keepOnOutsideClick
      disableClose={busy}
      title={t(startWithAbha ? "receptionist.intake.withAbha" : "receptionist.intake.standard")}
      actions={abhaReview ? undefined : (
        <div className="flex w-full flex-wrap items-center justify-end gap-3">
          {!busy && blockers.length > 0 ? (
            <p className="mr-auto min-w-0 flex-1 text-xs text-muted-foreground">
              {t("receptionist.ui.stillNeededValue", { value: blockers.join(", ") })}
            </p>
          ) : null}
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
            disabled={!canSubmit}
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy ? t("forms.saving") : t("receptionist.registerPatient")}
          </button>
        </div>
      )}
    >
      <AbhaRegistrationStart
        offer={abhaOffer}
        review={abhaReview}
        onReview={setAbhaReview}
        startOpen={startWithAbha && !abhaOffer}
        onFill={fillFromAbha}
        onClear={clearAbha}
        onExisting={(chart, linked) => onExisting({
          id: chart.patient_id, uhid: chart.uhid, thid: chart.thid, full_name: chart.full_name, sex: chart.sex ?? "unknown",
          dob: chart.dob, age_years: chart.age_years, mobile_masked: chart.mobile_masked, match_score: 1, matched_on: "abha",
        }, linked)}
      >
        <form id={formId} onSubmit={submit} className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-sm sm:col-span-2">
              <span className="text-muted-foreground">{t("field.fullName")} *</span>
              <input
                required
                className={inputClass(Boolean(fullName) && !fullNameValid)}
                aria-invalid={Boolean(fullName) && !fullNameValid}
                name="full_name"
                autoComplete="off"
                value={fullName}
                disabled={locked.name}
                onChange={(e) => setFullName(e.target.value)}
                minLength={2}
              />
              {fullName && !fullNameValid ? (
                <span className="text-xs text-danger">{t("receptionist.ui.enterAValidNameWithoutDigits")}</span>
              ) : null}
            </label>

            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">{t("field.sex")} *</span>
              <select
                required
                className={inputClass(false)}
                name="sex"
                value={sex}
                disabled={locked.sex}
                onChange={(e) => setSex(e.target.value as PatientCreate["sex"] | "")}
              >
                <option value="">{t("common.select")}…</option>
                {SEXES.map((value) => (
                  <option key={value} value={value}>
                    {t(SEX_LABEL_KEYS[value])}
                  </option>
                ))}
              </select>
            </label>

            <div className="space-y-1 text-sm">
              <div className="flex items-center justify-between">
                <label htmlFor={`${formId}-birth`} className="text-muted-foreground">{t("patient.fieldBirth")} *</label>
                {derivedAge && (
                  <span className="rounded bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">{derivedAge.displayText}</span>
                )}
              </div>
              {/* Either, never both: a recorded DOB and a recorded age that disagree
                  are worse than one honest value. */}
              <BirthField
                mode={ageMode}
                onMode={setAgeMode}
                invalid={ageProvided && !ageValid}
                disabled={locked.birth}
              >
                {ageMode === "dob" ? (
                  <input
                    type="date"
                    id={`${formId}-birth`}
                    name="dob"
                    className={BIRTH_INPUT}
                    aria-invalid={Boolean(dob) && !ageValid}
                    value={dob}
                    disabled={locked.birth}
                    onChange={(e) => setDob(e.target.value)}
                    max={today}
                    required
                  />
                ) : (
                  <input
                    type="number"
                    id={`${formId}-birth`}
                    name="age_years"
                    min={0}
                    max={130}
                    placeholder={t("receptionist.ui.aboutHowOldYears")}
                    className={BIRTH_INPUT}
                    aria-invalid={Boolean(ageYears) && !ageValid}
                    value={ageYears}
                    disabled={locked.birth}
                    onChange={(e) => setAgeYears(e.target.value)}
                    required
                  />
                )}
              </BirthField>
              {ageError ? <span className="text-xs text-danger">{ageError}</span> : null}
              {isMinor ? (
                <span className="text-xs text-muted-foreground">{t("receptionist.ui.under18EnterTheGuardianUnder")}</span>
              ) : null}
            </div>

            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">{t("field.mobile")}</span>
              <input
                className={inputClass(!mobileValid)}
                name="mobile"
                autoComplete="off"
                aria-invalid={!mobileValid}
                value={mobile}
                onChange={(e) => setMobile(e.target.value)}
                inputMode="tel"
                maxLength={18}
                placeholder={t("patient.mobilePlaceholder")}
              />
              {!mobileValid ? (
                <span className="text-xs text-danger">{t("receptionist.ui.enterAValidIndianMobileNumber")}</span>
              ) : null}
            </label>

            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">{t("field.abha")}</span>
              <input
                className={inputClass(!abhaValid)}
                aria-invalid={!abhaValid}
                name="abha_number"
                autoComplete="off"
                value={abha}
                disabled={locked.abha}
                onChange={(e) => setAbha(e.target.value)}
                inputMode="numeric"
                maxLength={20}
              />
              {!abhaValid ? (
                <span className="text-xs text-danger">{t("receptionist.ui.abhaNumberMustContain14Digits")}</span>
              ) : null}
            </label>

            {/* Patient Photo Selection (HD-08) */}
            <div className="space-y-1 text-sm sm:col-span-2">
              <span className="text-muted-foreground">{t("receptionist.ui.patientPhotographOptionalMax2mb")}</span>
              <div className="flex items-center gap-4 pt-1">
                {photoPreview ? (
                  <div className="relative">
                    {/* A local blob: preview of a file not yet uploaded; the Next image
                        optimizer cannot fetch blob URLs, so next/image adds nothing here. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={photoPreview}
                      alt={t("receptionist.ui.patientPreview")}
                      className="h-16 w-16 rounded-full border border-border object-cover shadow-sm"
                    />
                    <button
                      type="button"
                      onClick={handleClearPhoto}
                      aria-label={t("receptionist.photoRemove")}
                      className="absolute -right-1 -top-1 rounded-full bg-danger px-1.5 py-0.5 text-[10px] font-bold text-white shadow"
                    >
                      ✕
                    </button>
                  </div>
                ) : null}
                <input
                  type="file"
                  name="photo"
                  aria-label={t("receptionist.ui.patientPhotographOptionalMax2mb")}
                  accept={PHOTO_MIME_TYPES.join(",")}
                  onChange={handlePhotoChange}
                  className="text-xs text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-foreground hover:file:bg-muted/80"
                />
              </div>
            </div>
          </div>

          {/* Additional Demographics & Structured Address Accordion (HD-06, HD-07) */}
          <div className="border-t border-border/80 pt-3">
            <button
              type="button"
              onClick={() => setShowAddressDetails((shown) => !shown)}
              aria-expanded={showAddressDetails || isMinor}
              className="flex items-center gap-1.5 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
            >
              {showAddressDetails || isMinor ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
              {t(isMinor ? "receptionist.moreDetailsMinor" : "receptionist.moreDetails")}
            </button>

            {(showAddressDetails || isMinor) && (
              <div className="mt-4 grid gap-4 sm:grid-cols-2 rounded-lg border border-border/60 bg-muted/10 p-4">
                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">{t("field.guardianName")}</span>
                  <input
                    className={inputClass(!guardianNameValid || guardianMissing)}
                    aria-invalid={!guardianNameValid || guardianMissing}
                    name="guardian_name"
                    autoComplete="off"
                    value={guardianName}
                    onChange={(e) => setGuardianName(e.target.value)}
                    placeholder={t("receptionist.phGuardianName")}
                  />
                  {!guardianNameValid ? (
                    <span className="text-xs text-danger">{t("receptionist.ui.enterAValidNameWithoutDigits")}</span>
                  ) : guardianMissing ? (
                    <span className="text-xs text-danger">{t("receptionist.ui.aPatientUnder18NeedsA")}</span>
                  ) : null}
                </label>

                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">{t("field.guardianRelationship")}</span>
                  <select
                    className={inputClass(relationshipMissing)}
                    aria-invalid={relationshipMissing}
                    name="guardian_relationship"
                    autoComplete="off"
                    value={guardianRelationship}
                    onChange={(e) => setGuardianRelationship(e.target.value)}
                  >
                    <option value="">{t("receptionist.ui.selectRelationship")}</option>
                    {RELATIONSHIPS.map((value) => (
                      <option key={value} value={value}>{relationshipLabel(t, value)}</option>
                    ))}
                  </select>
                  {relationshipMissing ? (
                    <span className="text-xs text-danger">{t("receptionist.ui.chooseHowTheGuardianIsRelated")}</span>
                  ) : null}
                </label>

                <label className="space-y-1 text-sm sm:col-span-2">
                  <span className="text-muted-foreground">{t("field.address")}</span>
                  <input
                    className={inputClass(false)}
                    name="address_line"
                    autoComplete="off"
                    value={addressLine}
                    onChange={(e) => setAddressLine(e.target.value)}
                    placeholder={t("receptionist.phAddressLine")}
                  />
                </label>

                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">{t("field.villageTown")}</span>
                  <input
                    className={inputClass(false)}
                    name="village_town"
                    autoComplete="off"
                    value={villageTown}
                    onChange={(e) => setVillageTown(e.target.value)}
                    placeholder={t("receptionist.phVillage")}
                  />
                </label>

                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">{t("field.district")}</span>
                  <input
                    className={inputClass(false)}
                    name="district"
                    autoComplete="off"
                    value={district}
                    onChange={(e) => setDistrict(e.target.value)}
                    placeholder={t("receptionist.phDistrict")}
                  />
                </label>

                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">{t("field.state")}</span>
                  <select
                    className={inputClass(!stateValid)}
                    aria-invalid={!stateValid}
                    name="state_code"
                    autoComplete="off"
                    value={stateCode}
                    onChange={(e) => setStateCode(e.target.value)}
                  >
                    <option value="">{t("receptionist.selectState")}</option>
                    {INDIAN_STATES.map((state) => (
                      <option key={state.code} value={state.code}>
                        {localizeField(state.name, state.name_hi)}
                      </option>
                    ))}
                  </select>
                  {!stateValid ? <span className="text-xs text-danger">{t("receptionist.errState")}</span> : null}
                </label>

                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">{t("field.pincode")}</span>
                  <input
                    maxLength={6}
                    className={inputClass(!pincodeValid)}
                    aria-invalid={!pincodeValid}
                    name="pincode"
                    autoComplete="off"
                    value={pincode}
                    onChange={(e) => setPincode(digitsOnly(e.target.value))}
                    placeholder={t("receptionist.phPincode")}
                    inputMode="numeric"
                  />
                  {!pincodeValid ? <span className="text-xs text-danger">{t("receptionist.errPincode")}</span> : null}
                </label>
              </div>
            )}
          </div>

          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          {duplicateRefused && (
            <div role="alert" className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              <p className="font-semibold">{t("receptionist.ui.thisPatientMayAlreadyBeRegistered")}</p>
              <p>{t("receptionist.ui.sameNameAgeAndMobileAs")}</p>
              {duplicates.length > 0 ? (
                <ul className="list-disc pl-5">
                  {duplicates.map((candidate) => (
                    <li key={candidate.patient_id}>
                      {candidate.full_name}{" "}{t("receptionist.ui.uhid")}{" "}{candidate.uhid ?? t("receptionist.uhidNotIssued")}
                      {ageAndBirth(t, locale, candidate)}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p>{t("receptionist.ui.searchByUhidToOpenThat")}</p>
              <Link
                href="/receptionist/patient-search"
                className="mr-2 inline-block rounded-md border border-amber-400 bg-white px-3 py-1 text-xs font-semibold hover:bg-amber-100"
              >{t("receptionist.ui.openPatientSearch")}</Link>
              <button
                type="button"
                disabled={busy}
                onClick={(event) => void submit(event, true)}
                className="rounded-md border border-amber-400 bg-white px-3 py-1 text-xs font-semibold hover:bg-amber-100 disabled:opacity-50"
              >{t("receptionist.ui.differentPersonRegisterAnyway")}</button>
            </div>
          )}
        </form>
      </AbhaRegistrationStart>
    </Modal>
  );
}

export default RegistrationForm;
