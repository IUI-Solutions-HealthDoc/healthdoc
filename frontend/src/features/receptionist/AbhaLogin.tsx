"use client";

import { useEffect, useRef, useState } from "react";

import { ApiError, newIdempotencyKey } from "@/lib/api";
import { useRetryKey } from "@/lib/useRetryKey";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { useLocale, translate } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n";

import {
  getAbhaCaptcha,
  requestAbhaLoginOtp,
  requestAbhaProfileOtp,
  resendAbhaOtp,
  searchAbhaByMobile,
  selectAbhaLoginAccount,
  verifyAbhaLoginOtp,
  type AbhaCaptcha,
} from "./api";
import { OtpResend, RESEND_COOLDOWN_SECONDS, resendRefusal } from "./OtpResend";
import { digitsOnly, isValidAbhaInput, normaliseIndianMobileInput } from "./patientValidation";
import type { AbhaFoundProfile, AbhaIdentityLinked, AbhaLoginIdentifier, AbhaOtpRequested, AbhaSearchResult } from "./types";
import { useDeskRequest } from "./useDeskRequest";

/** How an existing ABHA is proven. "mobile" lists the ABHAs on a number first. */
type Method = "abha-number" | "aadhaar" | "abha-address" | "mobile";
type OtpBy = "mobile" | "aadhaar";

const METHODS: [Method, MessageKey][] = [
  ["abha-number", "receptionist.abha.methodAbhaMobile"],
  ["aadhaar", "receptionist.abha.methodAadhaar"],
  ["abha-address", "receptionist.abha.methodAddress"],
  ["mobile", "receptionist.abha.methodMobile"],
];
const FIELDS: Record<Method, { label: MessageKey; invalid: MessageKey; maxLength: number }> = {
  "abha-number": { label: "receptionist.abha.fieldAbhaNumber", invalid: "receptionist.msg.enterAValid14DigitAbha", maxLength: 20 },
  aadhaar: { label: "receptionist.abha.fieldAadhaar", invalid: "receptionist.ui.aadhaarNumberIsNotValid", maxLength: 14 },
  "abha-address": { label: "receptionist.abha.fieldAddress", invalid: "receptionist.msg.enterTheAbhaAddress", maxLength: 50 },
  mobile: { label: "receptionist.abha.fieldMobile", invalid: "receptionist.msg.pleaseEnterAValidMobileNumber", maxLength: 18 },
};
const GENDERS: Partial<Record<string, MessageKey>> = { M: "common.sexMale", F: "common.sexFemale", O: "common.sexOther" };
const NO_ABHA = ["abha_not_found_for_mobile", "abha_not_found_for_aadhaar"];

interface Props {
  /** Null before the person is registered: the proof then fills the form. */
  patientId: string | null;
  abhaNumber?: string | null;
  onVerified: (result: AbhaIdentityLinked) => void;
  /** NHA offers a new ABHA when the mobile or Aadhaar number has none (VRFY_ABHA_303/403). */
  onCreateNew: () => void;
}

/** The identifier as the API takes it, or null when it cannot be one. */
function readIdentifier(method: Method, typed: string, addressOtp: OtpBy): AbhaLoginIdentifier | null {
  if (method === "mobile") {
    const mobile = normaliseIndianMobileInput(typed);
    return mobile ? { mobile: mobile.slice(3) } : null;
  }
  if (method === "aadhaar") return digitsOnly(typed).length === 12 ? { aadhaar: digitsOnly(typed) } : null;
  if (method === "abha-address") {
    const address = typed.trim();
    return address.includes("@") && !address.includes(" ") ? { abha_address: address, address_otp: addressOtp } : null;
  }
  return isValidAbhaInput(typed) ? { abha_number: typed } : null;
}

const choice = (chosen: boolean, size: string) =>
  `rounded-md border ${size} ${chosen ? "border-primary bg-primary/10" : "border-border"}`;
const PRIMARY = "rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50";

/** M1 VRFY_ABHA_101-405: proving an ABHA the patient already has, with an OTP. */
export function AbhaLogin({ patientId, abhaNumber, onVerified, onCreateNew }: Props) {
  const { t } = useLocale();
  const { busy, run, cancel } = useDeskRequest();
  const [method, setMethod] = useState<Method>("abha-number");
  const [addressOtp, setAddressOtp] = useState<OtpBy>("mobile");
  const [identifier, setIdentifier] = useState(abhaNumber ?? "");
  const [captcha, setCaptcha] = useState<AbhaCaptcha | null>(null);
  const [captchaAnswer, setCaptchaAnswer] = useState("");
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  const [found, setFound] = useState<AbhaSearchResult | null>(null);
  const [profile, setProfile] = useState<AbhaFoundProfile | null>(null);
  const [session, setSession] = useState<AbhaOtpRequested | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState(0);
  const [otp, setOtp] = useState("");
  const [accounts, setAccounts] = useState<{ abha_number: string; name?: string | null }[]>([]);
  const [account, setAccount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [noAbha, setNoAbha] = useState(false);
  // The identifier the OTP went out for, in memory only, so a resend can supply
  // it again: the server never stores it, and an Aadhaar number leaves the screen.
  const requested = useRef<AbhaLoginIdentifier | null>(null);
  // One key per attempt, so an answer lost on the way can be asked for again.
  const retry = useRetryKey();

  // Searching shows every ABHA on a number, so it carries an image check
  // (VRFY_ABHA_301). One challenge is good for one request.
  const needsCaptcha = method === "mobile" && !found && !captcha && !captchaError;
  useEffect(() => {
    if (!needsCaptcha) return;
    let disposed = false;
    getAbhaCaptcha().then(
      (issued) => { if (!disposed) setCaptcha(issued); },
      (reason: unknown) => {
        if (!disposed) setCaptchaError(reason instanceof ApiError ? reason.message : translate("receptionist.msg.theImageCheckCouldNotBe"));
      },
    );
    return () => { disposed = true; };
  }, [needsCaptcha]);

  function newCaptcha() {
    setCaptcha(null);
    setCaptchaAnswer("");
    setCaptchaError(null);
  }

  function restart(next: Method = method) {
    cancel();
    requested.current = null;
    setMethod(next);
    setIdentifier(next === "abha-number" ? (abhaNumber ?? "") : "");
    newCaptcha();
    setFound(null);
    setProfile(null);
    setSession(null);
    setOtp("");
    setAccounts([]);
    setAccount("");
    setError(null);
    setNoAbha(false);
  }

  const refused = (fallback: MessageKey) => (reason: unknown) => {
    const code = reason instanceof ApiError ? apiErrorCode(reason.payload) : undefined;
    setNoAbha(NO_ABHA.includes(code ?? ""));
    // A refused OTP keeps the session: the desk types it again or asks for another.
    if (code === "otp_rejected" || code === "abdm_auth_failed") setOtp("");
    setError(reason instanceof ApiError ? reason.message : translate(fallback));
  };

  function begin() {
    setError(null);
    setNoAbha(false);
  }

  function otpSent(result: AbhaOtpRequested) {
    setSession(result);
    setOtp("");
    setResendAvailableAt(Date.now() + RESEND_COOLDOWN_SECONDS * 1000);
  }

  function proceed() {
    begin();
    const known = readIdentifier(method, identifier, addressOtp);
    // Checked on the click, not by greying the button out: NHA's cases press it
    // with a bad number and look for these words (VRFY_ABHA_301, 401).
    if (!known) {
      setError(translate(FIELDS[method].invalid));
      return;
    }
    if ("mobile" in known) {
      if (!captcha || !captchaAnswer.trim()) {
        setError(translate("receptionist.msg.enterTheCharactersShownInThe"));
        return;
      }
      const challenge = { captcha_id: captcha.captcha_id, captcha_answer: captchaAnswer.trim() };
      void run(
        () => searchAbhaByMobile(patientId, known.mobile, challenge, newIdempotencyKey()),
        (result) => { setFound(result); newCaptcha(); },
        (reason) => { newCaptcha(); refused("receptionist.abha.searchFailed")(reason); },
      );
      return;
    }
    void run(
      () => requestAbhaLoginOtp(patientId, known, newIdempotencyKey()),
      (result) => {
        requested.current = known;
        if ("aadhaar" in known) setIdentifier("");
        otpSent(result);
      },
      refused("receptionist.msg.abdmCouldNotSendTheOtp"),
    );
  }

  function sendProfileOtp() {
    begin();
    if (!found || !profile) {
      setError(translate("receptionist.abha.chooseProfile"));
      return;
    }
    void run(
      () => requestAbhaProfileOtp(found.session_id, profile.index, newIdempotencyKey()),
      otpSent,
      resendRefused,
    );
  }

  function resendRefused(reason: unknown) {
    const refusal = resendRefusal(reason);
    if (refusal?.exhausted) setSession((current) => current && { ...current, resends_remaining: 0 });
    else if (refusal) setResendAvailableAt(Date.now() + refusal.waitSeconds * 1000);
    refused("receptionist.msg.abdmCouldNotResendTheOtp")(reason);
  }

  function resend() {
    const known = requested.current;
    if (found) {
      sendProfileOtp();
    } else if (session && known) {
      begin();
      // The previous session is spent on the server; only the new one is valid.
      void run(() => resendAbhaOtp("existing", patientId, session.session_id, known, newIdempotencyKey()), otpSent, resendRefused);
    }
  }

  function verified(result: AbhaIdentityLinked) {
    if (result.next_step === "account_select" && result.accounts?.length) {
      setAccounts(result.accounts);
      setSession((current) => current && { ...current, session_id: result.session_id ?? current.session_id });
      setOtp("");
      return;
    }
    const answered = patientId === null
      ? Boolean(result.registration)
      : result.linked && result.linked_patient_id === patientId;
    if (!answered) {
      setError(translate("receptionist.msg.abdmDidNotConfirmIdentityBinding"));
      return;
    }
    requested.current = null;
    onVerified(result);
  }

  function verifyOtp() {
    if (!session) return;
    begin();
    void run(() => verifyAbhaLoginOtp(session.session_id, otp, retry.keyFor(["login", session.session_id, otp])), verified, refused("receptionist.msg.abdmCouldNotVerifyTheOtp"));
  }

  function chooseAccount() {
    if (!session || !account) return;
    begin();
    void run(
      () => selectAbhaLoginAccount(patientId, session.session_id, account,
        retry.keyFor(["account", session.session_id, account])),
      verified,
      refused("receptionist.msg.abdmCouldNotConfirmThatAccount"),
    );
  }

  const describe = (row: AbhaFoundProfile) => {
    const gender = row.gender ? GENDERS[row.gender.toUpperCase()] : undefined;
    return [row.name, row.abha_number, gender ? t(gender) : row.gender].filter(Boolean).join(" · ");
  };
  const startAgain = (
    <button type="button" disabled={busy} onClick={() => restart()} className="text-sm underline">{t("receptionist.abha.startAgain")}</button>
  );

  return (
    <div className="space-y-4">
      {!session && !found ? (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t("receptionist.ui.verificationMethod")}>
            {METHODS.map(([value, label]) => (
              <button key={value} type="button" onClick={() => restart(value)} aria-pressed={method === value} className={choice(method === value, "px-3 py-1.5 text-xs")}>{t(label)}</button>
            ))}
          </div>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t(FIELDS[method].label)}</span>
            <input
              value={identifier}
              onChange={(event) => setIdentifier(event.target.value)}
              inputMode={method === "abha-address" ? "text" : "numeric"}
              autoComplete="off"
              maxLength={FIELDS[method].maxLength}
              className="w-full rounded-md border border-border px-3 py-2"
            />
          </label>
          {method === "abha-address" ? (
            <div className="flex flex-wrap gap-2" role="group" aria-label={t("receptionist.ui.abhaAddressOtp")}>
              <button type="button" onClick={() => setAddressOtp("mobile")} aria-pressed={addressOtp === "mobile"} className={choice(addressOtp === "mobile", "px-3 py-1.5 text-xs")}>{t("receptionist.abha.methodAbhaMobile")}</button>
              <button type="button" onClick={() => setAddressOtp("aadhaar")} aria-pressed={addressOtp === "aadhaar"} className={choice(addressOtp === "aadhaar", "px-3 py-1.5 text-xs")}>{t("receptionist.abha.methodAadhaar")}</button>
            </div>
          ) : null}
          {method === "mobile" ? (
            <div className="space-y-2 text-sm" aria-label={t("receptionist.ui.imageCheck")}>
              {captchaError ? (
                <p role="alert" className="text-danger">{captchaError}</p>
              ) : captcha ? (
                // eslint-disable-next-line @next/next/no-img-element -- a one-use data URI, not an optimisable asset
                <img src={captcha.image} alt={t("receptionist.ui.typeTheCharactersShownInThis")} width={170} height={56} className="rounded border border-border" />
              ) : (
                <p role="status" className="text-muted-foreground">{t("receptionist.ui.loadingTheImageCheck")}</p>
              )}
              <div className="flex gap-2">
                <input name="captcha_answer" value={captchaAnswer} onChange={(event) => setCaptchaAnswer(event.target.value.toUpperCase())}
                  autoComplete="off" maxLength={8} placeholder={t("receptionist.ui.charactersInTheImage")} className="w-full rounded-md border border-border px-3 py-2" />
                <button type="button" onClick={newCaptcha} className="shrink-0 whitespace-nowrap rounded-md border border-border px-3 py-2">{t("receptionist.ui.newImage")}</button>
              </div>
            </div>
          ) : null}
          <button type="button" disabled={busy} onClick={proceed} className={PRIMARY}>
            {busy ? t("receptionist.abha.requestingOtp") : t(method === "mobile" ? "receptionist.abha.findProfiles" : "receptionist.abha.sendOtp")}
          </button>
        </>
      ) : accounts.length > 0 ? (
        <fieldset className="space-y-3">
          <legend className="text-sm text-muted-foreground">{t("receptionist.ui.abdmReturnedMoreThanOneAccount")}</legend>
          {accounts.map((row) => (
            <label key={row.abha_number} className="flex items-center gap-2 text-sm">
              <input type="radio" name="abha-account" value={row.abha_number} checked={account === row.abha_number} onChange={() => setAccount(row.abha_number)} />
              <span>{row.abha_number}{row.name ? ` · ${row.name}` : ""}</span>
            </label>
          ))}
          <div className="flex gap-3">
            <button type="button" disabled={busy || !account} onClick={chooseAccount} className={PRIMARY}>{t(patientId ? "receptionist.abha.linkSelectedAccount" : "receptionist.abha.useSelectedAccount")}</button>
            {startAgain}
          </div>
        </fieldset>
      ) : !session && found ? (
        <fieldset className="space-y-3">
          <legend className="text-sm text-muted-foreground">{t("receptionist.abha.profilesOnMobile")}</legend>
          {found.profiles.map((row) => (
            <label key={row.index} className="flex items-center gap-2 text-sm">
              <input type="radio" name="abha-profile" value={row.index} checked={profile?.index === row.index} onChange={() => setProfile(row)} />
              <span>{describe(row)}</span>
            </label>
          ))}
          <div className="flex gap-3">
            <button type="button" disabled={busy} onClick={sendProfileOtp} className={PRIMARY}>{busy ? t("receptionist.abha.requestingOtp") : t("receptionist.abha.sendOtp")}</button>
            {startAgain}
          </div>
        </fieldset>
      ) : session ? (
        <div className="space-y-3">
          {profile ? <p className="text-sm font-medium">{describe(profile)}</p> : null}
          {session.masked_mobile ? <p className="text-sm text-muted-foreground">{t("receptionist.ui.abdmResponseMaskedmobile", { maskedMobile: session.masked_mobile })}</p> : null}
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("receptionist.abha.fieldOtp")}</span>
            <input value={otp} onChange={(event) => setOtp(digitsOnly(event.target.value))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} className="w-full rounded-md border border-border px-3 py-2" />
          </label>
          <OtpResend key={resendAvailableAt} remaining={session.resends_remaining ?? 0} availableAt={resendAvailableAt} busy={busy} onResend={resend} />
          <div className="flex gap-3">
            <button type="button" disabled={busy || otp.length !== 6} onClick={verifyOtp} className={PRIMARY}>
              {busy ? t("receptionist.abha.verifying") : t(patientId ? "receptionist.abha.verifyAndLink" : "receptionist.abha.verifyOtp")}
            </button>
            {startAgain}
          </div>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      {noAbha ? (
        <button type="button" onClick={onCreateNew} className="rounded-md border border-border px-3 py-2 text-sm">{t("receptionist.abha.createNew")}</button>
      ) : null}
    </div>
  );
}
