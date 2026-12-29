"use client";

import { useEffect, useRef, useState } from "react";

import { ApiError, newIdempotencyKey } from "@/lib/api";
import { useRetryKey } from "@/lib/useRetryKey";
import { useLocale, translate } from "@/lib/i18n";

import {
  downloadNhaAbhaCard,
  getAbhaEnrolmentDeclaration,
  keepEnrolmentAbhaAddress,
  requestAbhaEnrolmentOtp,
  requestEnrolmentMobileOtp,
  resendAbhaOtp,
  submitEnrolmentAbhaAddress,
  verifyAbhaEnrolmentOtp,
  verifyEnrolmentMobileOtp,
} from "./api";
import { AbhaAddressStep } from "./AbhaAddressStep";
import { AbhaConsentDeclaration, declarationAccepted, defaultTicks } from "./AbhaConsentDeclaration";
import { AbhaLogin } from "./AbhaLogin";
import { AbhaProfileDetails } from "./AbhaProfileDetails";
import { DemographicAbhaEnrolment } from "./DemographicAbhaEnrolment";
import { DrivingLicenceAbhaEnrolment } from "./DrivingLicenceAbhaEnrolment";
import { OtpResend, RESEND_COOLDOWN_SECONDS, resendRefusal } from "./OtpResend";
import { digitsOnly, normaliseIndianMobileInput } from "./patientValidation";
import type { AbhaDeclaration, AbhaIdentityLinked, ConsentLanguage } from "./types";

/** Official M1 collection grant. The statements shown beside it are NHA's
 *  published consent (or HealthDoc's labelled Hindi translation), rendered by
 *  the server for this patient and facility. */
const ENROLMENT_CONSENT = {
  granted: true,
  code: "abha-enrollment",
  version: "1.4",
};


/** "demographic": M1 CRT_ABHA_301-309, Aadhaar demographics without an OTP.
 *  "licence": M1 CRT_ABHA_401-411, a driving licence; yields an enrolment number. */
type Flow = "existing" | "new" | "demographic" | "licence";

interface Props {
  /** The optional fields prefill demographic ABHA creation; the desk confirms them. */
  patient: {
    id: string; full_name: string; abha_number?: string | null;
    sex?: string | null; dob?: string | null; mobile?: string | null;
    address_line?: string | null; pincode?: string | null;
  };
  /** An ABHA that was proved and linked before this panel opened. */
  linkedAbha?: AbhaIdentityLinked | null;
}

function refusalCode(reason: unknown): string | null {
  if (!(reason instanceof ApiError)) return null;
  const payload = (reason as { payload?: unknown }).payload;
  return payload && typeof payload === "object" && typeof (payload as { code?: unknown }).code === "string"
    ? (payload as { code: string }).code
    : null;
}

export function AbhaIdentityPanel({ patient, linkedAbha }: Props) {
  // Keep the boundary here, not only at one call site: every consumer must
  // discard the previous patient's OTP, success and identifier before paint.
  return <PatientAbhaIdentity key={patient.id} patient={patient} linkedAbha={linkedAbha} />;
}

function PatientAbhaIdentity({ patient, linkedAbha }: Props) {
  const { t } = useLocale();
  const [flow, setFlow] = useState<Flow>("existing");
  const [aadhaar, setAadhaar] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [maskedMobile, setMaskedMobile] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [mobile, setMobile] = useState("");
  const [linked, setLinked] = useState<AbhaIdentityLinked | null>(linkedAbha ?? null);
  const [declaration, setDeclaration] = useState<AbhaDeclaration | null>(null);
  const [declarationError, setDeclarationError] = useState<string | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [consentLanguage, setConsentLanguage] = useState<ConsentLanguage>("en");
  const [enrolPhase, setEnrolPhase] = useState<"aadhaar" | "mobile" | "address">("aadhaar");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [addressEnding, setAddressEnding] = useState("@abdm");
  const [addressRefused, setAddressRefused] = useState(false);
  const communicationMobile = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendsRemaining, setResendsRemaining] = useState<number | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState<number | null>(null);
  const lifecycle = useRef({ active: false, generation: 0, pending: false });
  // One key per attempt: an answer lost on the way is asked for again with the
  // same key, because the OTP behind it is already spent.
  const retry = useRetryKey();
  // The Aadhaar number the OTP was requested for, kept in memory only so a
  // resend can re-supply it (the server never stores it). Cleared with the
  // session and never rendered after the request leaves the screen.
  const requestedAadhaar = useRef<string | null>(null);

  useEffect(() => {
    const current = lifecycle.current;
    current.active = true;
    return () => {
      current.active = false;
      current.generation += 1;
      current.pending = false;
      requestedAadhaar.current = null;
    };
  }, []);

  const needsDeclaration = flow === "new" && !sessionId && !declaration && !declarationError;
  useEffect(() => {
    if (!needsDeclaration) return;
    let disposed = false;
    getAbhaEnrolmentDeclaration(patient.id, consentLanguage).then(
      (shown) => {
        if (disposed) return;
        setDeclaration(shown);
        // NHA's published form shows statements 1, 3, 4 and 5 ticked; the
        // patient may untick the optional ones, and both confirmations start empty.
        setTicks(defaultTicks(shown));
      },
      (reason: unknown) => {
        if (!disposed) {
          setDeclarationError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.theAbhaConsentCouldNotBe"));
        }
      },
    );
    return () => { disposed = true; };
  }, [needsDeclaration, patient.id, consentLanguage]);

  function beginRequest(): number | null {
    if (!lifecycle.current.active || lifecycle.current.pending) return null;
    lifecycle.current.pending = true;
    return ++lifecycle.current.generation;
  }

  function isCurrent(generation: number): boolean {
    return lifecycle.current.active && lifecycle.current.generation === generation;
  }

  function resetSession() {
    lifecycle.current.generation += 1;
    lifecycle.current.pending = false;
    requestedAadhaar.current = null;
    setBusy(false);
    setSessionId(null);
    setMaskedMobile(null);
    setOtp("");
    setMobile("");
    setLinked(null);
    setError(null);
    setResendsRemaining(null);
    setResendAvailableAt(null);
    setEnrolPhase("aadhaar");
    setSuggestions([]);
    setAddressRefused(false);
    setDeclaration(null);
    setDeclarationError(null);
    setTicks({});
    communicationMobile.current = null;
  }

  const digits = digitsOnly(aadhaar);
  const otpValid = /^\d{6}$/.test(otp);
  const mobileNormalised = mobile.trim() ? normaliseIndianMobileInput(mobile) : null;
  const mobileValid = !mobile.trim() || mobileNormalised !== null;
  // ABDM's byAadhaar refuses an enrolment without the communication mobile
  // (live, 6 Oct 2026), so a new ABHA cannot be verified without one.
  const enrolMobileMissing = mobileNormalised === null;

  function changeFlow(next: Flow) {
    resetSession();
    setFlow(next);
    setAadhaar("");
  }

  function applyRequested(result: { session_id: string; masked_mobile: string | null; resends_remaining?: number }) {
    setSessionId(result.session_id);
    setMaskedMobile(result.masked_mobile);
    setOtp("");
    setResendsRemaining(result.resends_remaining ?? 0);
    setResendAvailableAt(Date.now() + RESEND_COOLDOWN_SECONDS * 1000);
  }

  function applyResendRefusal(reason: unknown) {
    const refusal = resendRefusal(reason);
    if (refusal?.exhausted) setResendsRemaining(0);
    else if (refusal) setResendAvailableAt(Date.now() + refusal.waitSeconds * 1000);
  }

  async function requestOtp() {
    if (!declaration || !declarationAccepted(declaration, ticks)) {
      setError(translate("receptionist.msg.completeThePatientSAbhaConsent"));
      return;
    }
    if (digits.length !== 12) {
      // NHA's expected wording: CRT_ABHA_104/204/304.
      setError(translate("receptionist.ui.aadhaarNumberIsNotValid"));
      return;
    }
    const consent = { ...ENROLMENT_CONSENT, language: declaration.language, statements: ticks, declaration_sha256: declaration.sha256 };
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await requestAbhaEnrolmentOtp(patient.id, aadhaar, consent, newIdempotencyKey());
      if (!isCurrent(generation)) return;
      requestedAadhaar.current = digits;
      applyRequested(result);
      // An Aadhaar number does not stay on screen while the OTP is entered.
      setAadhaar("");
    } catch (reason) {
      if (isCurrent(generation)) setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.abdmCouldNotSendTheOtp"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  async function resendOtp() {
    const current = requestedAadhaar.current;
    if (!sessionId || !current) return;
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await resendAbhaOtp("new", patient.id, sessionId, { aadhaar: current }, newIdempotencyKey());
      if (!isCurrent(generation)) return;
      // The previous session is spent server-side; only the new one is valid.
      applyRequested(result);
    } catch (reason) {
      if (!isCurrent(generation)) return;
      applyResendRefusal(reason);
      setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.abdmCouldNotResendTheOtp"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  async function verifyOtp() {
    if (!sessionId || !otpValid || !mobileValid) {
      setError(translate("receptionist.msg.enterTheOtpSentToThe"));
      return;
    }
    if (enrolMobileMissing) {
      setError(translate("receptionist.msg.enterThePatientS10Digit"));
      return;
    }
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await verifyAbhaEnrolmentOtp(sessionId, otp, mobileNormalised,
        retry.keyFor(["enrol", sessionId, otp, mobileNormalised]));
      if (!isCurrent(generation)) return;
      if (!result.linked || result.linked_patient_id !== patient.id) {
        setError(translate("receptionist.msg.abdmDidNotConfirmIdentityBinding"));
        return;
      }
      if (result.next_step === "mobile_verify" && result.session_id) {
        setSessionId(result.session_id);
        setEnrolPhase("mobile");
        setOtp("");
        setLinked(null);
        // The Aadhaar OTP's count and masked number say nothing about the next OTP.
        setMaskedMobile(null);
        setResendsRemaining(null);
        setResendAvailableAt(null);
        return;
      }
      requestedAadhaar.current = null;
      setLinked(result);
      setOtp("");
      setMobile("");
      setSessionId(null);
      setResendsRemaining(null);
      setResendAvailableAt(null);
    } catch (reason) {
      if (!isCurrent(generation)) return;
      // A refused OTP (wrong, expired, over the attempt limit) keeps the
      // session: the desk retypes it or asks for a fresh one. Only clear the
      // typed code so the retry starts from an empty field.
      if (["otp_rejected", "abdm_auth_failed"].includes(refusalCode(reason) ?? "")) setOtp("");
      setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.abdmCouldNotVerifyTheOtp"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  async function sendCommunicationOtp() {
    if (!sessionId || mobileNormalised === null) {
      setError(translate("receptionist.msg.enterTheCommunicationMobileNumberTo"));
      return;
    }
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await requestEnrolmentMobileOtp(patient.id, sessionId, mobile, newIdempotencyKey());
      if (!isCurrent(generation)) return;
      communicationMobile.current = mobile;
      applyRequested(result);
    } catch (reason) {
      if (!isCurrent(generation)) return;
      applyResendRefusal(reason);
      setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.abdmCouldNotSendTheMobile"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  async function verifyCommunicationOtp() {
    if (!sessionId || !otpValid) {
      setError(translate("receptionist.msg.enterTheOtpSentToThe2"));
      return;
    }
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await verifyEnrolmentMobileOtp(sessionId, otp, retry.keyFor(["mobile", sessionId, otp]));
      if (!isCurrent(generation)) return;
      setSuggestions(result.suggested_addresses ?? []);
      if (result.address_ending) setAddressEnding(result.address_ending);
      setAddressRefused(false);
      setEnrolPhase("address");
      setOtp("");
      setSessionId(result.session_id ?? sessionId);
    } catch (reason) {
      if (!isCurrent(generation)) return;
      if (["otp_rejected", "abdm_auth_failed"].includes(refusalCode(reason) ?? "")) setOtp("");
      setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.abdmCouldNotVerifyTheMobile"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  /** With an address, asks ABDM for it; without one, keeps what ABDM already gave. */
  async function finishAddress(address: string | null) {
    if (!sessionId) return;
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = address === null
        ? await keepEnrolmentAbhaAddress(patient.id, sessionId, retry.keyFor(["keep", sessionId]))
        : await submitEnrolmentAbhaAddress(patient.id, sessionId, address, retry.keyFor(["address", sessionId, address]));
      if (!isCurrent(generation)) return;
      setLinked(result);
      setSessionId(null);
    } catch (reason) {
      if (!isCurrent(generation)) return;
      const code = refusalCode(reason);
      setAddressRefused(code === "abha_address_exists" || code === "abha_address_refused");
      setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.abdmCouldNotSaveThisAbha"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  async function downloadCard() {
    const generation = beginRequest();
    if (generation === null) return;
    setBusy(true);
    setError(null);
    try {
      const blob = await downloadNhaAbhaCard(patient.id);
      if (!isCurrent(generation)) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "nha-abha-card";
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (reason) {
      if (isCurrent(generation)) setError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.theNhaAbhaCardCouldNot"));
    } finally {
      if (isCurrent(generation)) {
        lifecycle.current.pending = false;
        setBusy(false);
      }
    }
  }

  if (linked) {
    return (
      <section className="surface-card space-y-2 border border-success/30 bg-success-muted p-5" aria-live="polite">
        <p className="font-medium">{t("receptionist.ui.abhaVerifiedAndLinked")}</p>
        <p className="font-mono text-lg">{linked.abha_number}</p>
        {linked.abha_address ? <p className="text-sm text-muted-foreground">{linked.abha_address}</p> : null}
        {linked.has_nha_card ? <AbhaProfileDetails patientId={patient.id} /> : null}
        <p className="text-sm text-muted-foreground">{t("receptionist.ui.theHospitalUhidCardIsPrinted")}</p>
        {linked.has_nha_card ? (
          <button type="button" disabled={busy} onClick={() => void downloadCard()} className="rounded-md border border-border px-3 py-2 text-sm">{t("receptionist.ui.downloadNhaAbhaCard")}</button>
        ) : (
          <p className="text-sm text-muted-foreground">{t("receptionist.ui.nhaAbhaCardIsUnavailableUntil")}</p>
        )}
        {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      </section>
    );
  }

  return (
    <section className="surface-card space-y-4 p-5">
      <div>
        <h3 className="font-medium">{t("receptionist.abha.title")}</h3>
        <p className="text-sm text-muted-foreground">
          {t("receptionist.abha.verifyLinkIntro", { name: patient.full_name })}
        </p>
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label={t("receptionist.ui.abhaIdentityFlow")}>
        <button type="button" onClick={() => changeFlow("existing")} aria-pressed={flow === "existing"} className={`rounded-md border px-3 py-2 text-sm ${flow === "existing" ? "border-primary bg-primary/10" : "border-border"}`}>{t("receptionist.abha.useExisting")}</button>
        <button type="button" onClick={() => changeFlow("new")} aria-pressed={flow === "new"} className={`rounded-md border px-3 py-2 text-sm ${flow === "new" ? "border-primary bg-primary/10" : "border-border"}`}>{t("receptionist.abha.create")}</button>
        <button type="button" onClick={() => changeFlow("demographic")} aria-pressed={flow === "demographic"} className={`rounded-md border px-3 py-2 text-sm ${flow === "demographic" ? "border-primary bg-primary/10" : "border-border"}`}>{t("receptionist.abha.createDemographic")}</button>
        <button type="button" onClick={() => changeFlow("licence")} aria-pressed={flow === "licence"} className={`rounded-md border px-3 py-2 text-sm ${flow === "licence" ? "border-primary bg-primary/10" : "border-border"}`}>{t("receptionist.abha.createLicence")}</button>
      </div>

      {flow === "demographic" ? (
        <DemographicAbhaEnrolment patient={patient} onLinked={setLinked} />
      ) : null}
      {flow === "licence" ? <DrivingLicenceAbhaEnrolment patient={patient} /> : null}

      {flow === "existing" ? (
        <AbhaLogin patientId={patient.id} abhaNumber={patient.abha_number} onVerified={setLinked} onCreateNew={() => changeFlow("new")} />
      ) : null}

      {flow !== "new" ? null : !sessionId ? (
        <div className="space-y-3">
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("receptionist.abha.fieldAadhaar")}</span>
            <input value={aadhaar} onChange={(event) => setAadhaar(event.target.value)} inputMode="numeric" autoComplete="off" maxLength={14} className="w-full rounded-md border border-border px-3 py-2" />
          </label>
          <AbhaConsentDeclaration
            declaration={declaration}
            error={declarationError}
            ticks={ticks}
            onTick={(id, checked) => setTicks((current) => ({ ...current, [id]: checked }))}
            language={consentLanguage}
            onLanguage={(next) => {
              if (next === consentLanguage) return;
              setConsentLanguage(next);
              setDeclaration(null);
              setDeclarationError(null);
              setTicks({});
            }}
          />
          <button type="button" disabled={busy || !declarationAccepted(declaration, ticks)} onClick={() => void requestOtp()} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? t("receptionist.abha.requestingOtp") : t("receptionist.abha.sendOtp")}</button>
        </div>
      ) : enrolPhase === "mobile" ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{t("receptionist.ui.verifyTheCommunicationMobileInThis")}</p>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("receptionist.abha.fieldMobile")}</span>
            <input value={mobile} onChange={(event) => setMobile(event.target.value)} inputMode="tel" autoComplete="tel" aria-invalid={!mobileValid} className={`w-full rounded-md border px-3 py-2 ${mobileValid ? "border-border" : "border-danger"}`} />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("receptionist.abha.fieldMobileOtp")}</span>
            <input value={otp} onChange={(event) => setOtp(digitsOnly(event.target.value))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} className="w-full rounded-md border border-border px-3 py-2" />
          </label>
          {maskedMobile ? <p className="text-sm text-muted-foreground">{t("receptionist.ui.abdmResponseMaskedmobile", { maskedMobile })}</p> : null}
          {resendAvailableAt !== null ? (
            <OtpResend key={resendAvailableAt} remaining={resendsRemaining ?? 0} availableAt={resendAvailableAt} busy={busy || mobileNormalised === null} onResend={() => void sendCommunicationOtp()} />
          ) : null}
          <div className="flex gap-3">
            {resendAvailableAt === null ? (
              <button type="button" disabled={busy || mobileNormalised === null} onClick={() => void sendCommunicationOtp()} className="rounded-md border border-border px-3 py-2 text-sm">{t("receptionist.abha.sendMobileOtp")}</button>
            ) : null}
            <button type="button" disabled={busy || !otpValid} onClick={() => void verifyCommunicationOtp()} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{t("receptionist.abha.verifyMobile")}</button>
          </div>
        </div>
      ) : enrolPhase === "address" ? (
        <AbhaAddressStep suggestions={suggestions} ending={addressEnding} busy={busy} refused={addressRefused}
          onSave={(address) => void finishAddress(address)} onKeep={() => void finishAddress(null)}
          onNew={() => { setAddressRefused(false); setError(null); }} />
      ) : (
        <div className="space-y-3">
          {maskedMobile ? <p className="text-sm text-muted-foreground">{t("receptionist.ui.abdmResponseMaskedmobile", { maskedMobile })}</p> : null}
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("receptionist.abha.fieldOtp")}</span>
            <input value={otp} onChange={(event) => setOtp(digitsOnly(event.target.value))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} className="w-full rounded-md border border-border px-3 py-2" />
          </label>
          {resendAvailableAt !== null ? (
            <OtpResend key={resendAvailableAt} remaining={resendsRemaining ?? 0} availableAt={resendAvailableAt} busy={busy} onResend={() => void resendOtp()} />
          ) : null}
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("receptionist.ui.mobileNumberForThisAbhaRequired")}</span>
            <input value={mobile} onChange={(event) => setMobile(event.target.value)} inputMode="tel" autoComplete="tel" aria-invalid={!mobileValid} className={`w-full rounded-md border px-3 py-2 ${mobileValid ? "border-border" : "border-danger"}`} />
          </label>
          <div className="flex gap-3">
            <button type="button" disabled={busy || !otpValid || !mobileValid || enrolMobileMissing} onClick={() => void verifyOtp()} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? t("receptionist.abha.verifying") : t("receptionist.abha.verifyAndLink")}</button>
            <button type="button" disabled={busy} onClick={() => changeFlow("new")} className="text-sm underline">{t("receptionist.abha.startAgain")}</button>
          </div>
        </div>
      )}
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
    </section>
  );
}
