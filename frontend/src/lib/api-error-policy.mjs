export function apiErrorCode(value) {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.code === "string") return value.code;
  return apiErrorCode(value.detail) ?? apiErrorCode(value.message);
}

/**
 * Convert an API status + diagnostic payload into stable UI copy. The raw
 * payload remains on ApiError for logs and field mapping; it is never toast
 * text.
 *
 * @param {number} code
 * @param {unknown} [payload]
 */
export function userFacingApiError(code, payload) {
  const domainCode = apiErrorCode(payload);
  const domainMessages = {
    module_disabled: "This module is not enabled for your facility.",
    stale_write: "This record changed after you opened it. Reload and try again.",
    self_approval: "You cannot approve or reject your own request.",
    self_approval_not_allowed: "You cannot approve your own request.",
    self_verification_forbidden: "You recorded this item, so a different user must verify or sign it off.",
    self_deactivation_not_allowed: "You cannot deactivate your own account.",
    self_unmerge_not_allowed: "The approving user cannot also undo this merge.",
    prescription_already_dispensed: "This prescription has already been fully dispensed or cancelled.",
    item_already_dispensed: "This medicine has already been dispensed for this prescription.",
    substitution_pending: "A substitution request is already pending doctor approval for this medicine.",
    item_never_dispensed: "Cannot record a return because this medicine was never dispensed to this patient.",
    item_not_dispensed: "This medicine was not dispensed on the selected dispense record.",
    batch_required_for_resalable: "Select a batch to restock a resalable return.",
    not_pending: "This request has already been decided.",
    username_taken: "That username is already in use.",
    patient_not_found: "The requested patient was not found.",
    account_request_not_found: "The account request was not found.",
    actor_not_provisioned: "Sign-in succeeded, but this account is not linked to a HealthDoc staff profile. Ask your facility administrator to check account provisioning.",
    user_deactivated: "Your HealthDoc staff account is deactivated. Contact your facility administrator.",
    monitor_scope_missing: "No state or district has been assigned to this account yet. Contact the platform superadmin to grant an area.",
    abdm_rejected: "ABDM declined this request. Check the details before retrying; contact support if it continues.",
    // ABDM-1203: the licence record (Sarathi) did not match what was entered.
    abha_licence_rejected: "ABDM did not match these details to the driving licence record. Enter the licence number, name, date of birth and gender exactly as printed on the licence.",
    duplicate_abha: "This ABHA number is already linked to another patient. Open that record instead of linking it here.",
    abha_link_unavailable: "This ABHA number cannot be linked at this facility. Contact your facility administrator.",
    consent_manager_decision_forbidden: "Only an admin or doctor can record a consent manager's decision.",
    enrolment_consent_required: "Confirm the patient's enrolment consent before creating an ABHA.",
    enrolment_consent_refused: "ABHA enrolment stops when the patient does not consent.",
    enrolment_consent_language_unavailable: "Hindi enrolment consent is not available until an approved translation is loaded.",
    abha_address_refused: "ABDM did not accept this ABHA address; it may already exist. Choose another one, or proceed with the existing ABHA address.",
    // NHA's own wording for CRT_ABHA_112.
    abha_address_exists: "ABHA address already exists.",
    abha_address_invalid: "That is not a valid ABHA address. Check it against the rules beside the field.",
    abha_address_none: "ABDM holds no address for this ABHA yet. Choose or type one.",
    // NHA's own wording for VRFY_ABHA_304/305, then what else ABDM may mean by it.
    otp_rejected: "Invalid OTP. Please enter a valid OTP. If it keeps failing it may have expired; request a new one.",
    // NHA's own wording for CRT_ABHA_106 and every other resend case.
    otp_resend_exhausted: "Maximum OTP resend attempts reached. Please try again after 30 mins",
    otp_resend_too_soon: "An OTP was sent less than a minute ago. Wait for the countdown before asking for another.",
    // Demographic creation (CRT_ABHA_301-309): refusals the desk cannot see
    // as a highlighted field, so each needs its own words.
    abdm_demographic_not_enabled: "Creating an ABHA from Aadhaar demographics is not enabled for this facility. NHA must grant the demographic-authentication role and benefit name first. Use Create ABHA (Aadhaar OTP) instead.",
    abdm_demographic_not_permitted: "ABDM refused demographic ABHA creation for this facility. Contact your ABDM administrator.",
    abha_demographics_rejected: "ABDM did not accept these details for this Aadhaar number. Check name, date of birth and gender against the Aadhaar card.",
    lgd_code_unknown: "Choose the state and district again from the lists.",
    // NHA's own wording for VRFY_ABHA_302 and VRFY_ABHA_403.
    abha_not_found_for_mobile: "ABHA Number not found. We did not find any ABHA number linked to this mobile number. Please use ABHA linked mobile number.",
    abha_not_found_for_aadhaar: "No ABHA user is registered with this Aadhaar number.",
    // Releasing a chart PDF as a Health Document (HealthDocumentRecord).
    document_not_pdf: "Only a PDF can be released. Convert an image to PDF and upload that.",
    document_too_large: "A released document must be 1 MB or smaller.",
    document_already_released: "This file has already been released.",
    document_date_in_future: "The document date cannot be in the future.",
    document_title_required: "Give the document a title.",
    file_erased: "This file has been erased and cannot be released.",
    file_not_found: "That file is not on this patient's chart.",
    aadhaar_invalid: "ABDM did not accept this Aadhaar number. Check the 12 digits and try again.",
    abdm_auth_failed: "Invalid OTP. Please enter a valid OTP. If it keeps failing it may have expired; request a new one.",
    abha_mobile_required: "Enter the patient's 10-digit mobile number. ABDM needs it to create the ABHA.",
    abha_mobile_rejected: "ABDM did not accept this mobile number for the ABHA. Check the 10-digit number and try again.",
    // ABDM-1206: ABDM is up but cannot reach UIDAI, so no Aadhaar OTP can be sent.
    aadhaar_service_unavailable: "ABDM cannot reach the Aadhaar (UIDAI) service right now, so Aadhaar OTPs cannot be sent. Try again later, or verify with the ABHA-linked mobile instead.",
    abha_profile_unavailable: "The NHA ABHA card is not available until enrolment or login stores a profile credential.",
    abdm_account_selection_required: "ABDM returned more than one account. Do not continue until the patient chooses one.",
    abdm_requester_required: "Ask your facility administrator to verify your name, registration number, identifier type and issuing registry URI before requesting ABDM records.",
    invalid_abdm_requester_profile: "Enter the real registration number, identifier type and issuing registry URI together, or clear all three registration fields.",
    patient_already_enrolled: "This patient is already actively enrolled in the selected care programme.",
    enrolment_not_active: "Follow-up visits can only be recorded for active enrolments.",
    visit_date_in_future: "Follow-up visit date cannot be in the future.",
    duplicate_immunization_dose: "This vaccine dose has already been recorded for this patient.",
    reason_required: "Provide a reason for this status change.",
    bad_range: "Start date must be on or before end date.",
    range_too_long: "Select a date range of 31 days or fewer.",
    full_name_required: "Full name cannot be blank.",
    isolation_protocol_required: "Only isolation-protocol tasks require supervisor verification.",
  };
  if (domainCode && Object.hasOwn(domainMessages, domainCode)) {
    return domainMessages[domainCode];
  }

  // HealthDoc's own refusals carry a sentence written for the person at the
  // screen ("Choose a date from today to 60 days ahead"). Replacing it with
  // "check the highlighted fields" when nothing is highlighted, or "reload"
  // when reloading cannot help, hid the real reason (QA 12 Oct 2026). Text
  // relayed from ABDM is still never shown: it can carry upstream detail.
  const own = ownRefusalMessage(code, payload, domainCode);
  if (own) return own;
  const coded = codeOnlyMessage(code, payload, domainCode);
  if (coded) return coded;
  const plain = plainDetailMessage(code, payload);
  if (plain) return plain;

  if (code === 400 || code === 422) {
    return validationSummary(payload) ?? "Please check the highlighted fields and try again.";
  }
  if (code === 401) return "Your session has expired. Sign in again.";
  if (code === 403) return "You do not have permission to perform this action.";
  if (code === 404) return "The requested record was not found.";
  if (code === 409) {
    return "This request conflicts with the record's current state. Reload and try again.";
  }
  if (code === 429) return "Too many requests. Wait a moment and try again.";
  // Only the gateway statuses mean "not reachable right now". A 500 is a
  // server fault; calling it an outage sends the desk into a retry loop
  // instead of to the people who can fix it.
  if (code === 502 || code === 503 || code === 504) {
    return "The service is temporarily unavailable. Try again shortly.";
  }
  if (code >= 500) return "Something went wrong on the server. Report it to IT if it happens again.";
  return "The request could not be completed. Please try again.";
}

const RELAYED_PREFIXES = ["abdm", "abha", "aadhaar", "hip_", "hiu_", "gateway"];

function domainMessageText(value) {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.code === "string" && typeof value.message === "string") return value.message;
  return domainMessageText(value.detail);
}

function isPlainSentence(text) {
  return text.length > 0 && text.length <= 300 && !/[{}\[\]<>]|Traceback|Exception|SELECT |\bnull\b/.test(text);
}

function ownRefusalMessage(code, payload, domainCode) {
  if (![400, 404, 409, 422].includes(code) || !domainCode) return undefined;
  if (RELAYED_PREFIXES.some((prefix) => domainCode.toLowerCase().startsWith(prefix))) return undefined;
  const text = domainMessageText(payload);
  return typeof text === "string" && isPlainSentence(text.trim()) ? text.trim() : undefined;
}

/**
 * FastAPI's 422 list, reduced to the field and the reason. The submitted
 * value (`input`) is never echoed: it may be an identifier.
 */
/**
 * A refusal that carries only a code (`{"code": "insufficient_stock",
 * "short_by": "9"}`) used to become "check the highlighted fields" with
 * nothing highlighted (QA 16-17 Oct 2026). Known codes get a sentence built
 * from their numeric parameters; any other HealthDoc code is read as words.
 */
const CODE_SENTENCES = {
  insufficient_stock: (p) =>
    p.short_by
      ? `Not enough stock: short by ${p.short_by}. Reduce the quantity or tick "Keep the rest open".`
      : p.available !== undefined && p.requested !== undefined
        ? `Not enough stock: ${p.available} available, ${p.requested} requested. Reduce the quantity or tick "Keep the rest open".`
        : "Not enough stock for this quantity.",
  batch_expired: () => "This batch has expired and cannot be dispensed. Choose another batch.",
  allergy_conflict: () => "The patient has a recorded allergy to this medicine. Review the allergy before dispensing.",
  drug_interaction_conflict: () => "This medicine interacts with another on the prescription. Review the prescription first.",
  sample_not_ready_for_result: () => "The sample has not been received in the lab yet, so a result cannot be entered.",
  result_already_exists: () => "A result has already been entered for this test.",
  idempotency_key_reuse: () => "This form was already submitted with different values. Reload the page and enter it again.",
  invoice_not_found: () => "The invoice was not found.",
  consent_manager_inactive: () => "This consent manager is not active.",
  prescription_item_mismatch: () => "This line does not belong to the prescription being dispensed.",
  substitute_matches_prescribed_item: () => "The substitute is the same medicine as the one prescribed.",
  admission_order_already_pending: () => "Admission order already pending for this visit.",
  duplicate_prescription_medicine: () => "This medicine is already prescribed on this visit.",
};

function codeParams(value) {
  if (!value || typeof value !== "object") return {};
  if (typeof value.code === "string") return value;
  return codeParams(value.detail);
}

function codeOnlyMessage(code, payload, domainCode) {
  if (![400, 404, 409, 422].includes(code) || !domainCode) return undefined;
  if (RELAYED_PREFIXES.some((prefix) => domainCode.toLowerCase().startsWith(prefix))) return undefined;
  const params = {};
  for (const [key, val] of Object.entries(codeParams(payload))) {
    // Only quantities travel into the sentence; ids and free text never do.
    if (typeof val === "string" && /^-?\d+(\.\d+)?$/.test(val)) params[key] = val;
    if (typeof val === "number" && Number.isFinite(val)) params[key] = String(val);
  }
  if (Object.hasOwn(CODE_SENTENCES, domainCode)) return CODE_SENTENCES[domainCode](params);
  return codeAsSentence(domainCode);
}

function codeAsSentence(value) {
  if (!/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(value)) return undefined;
  const words = value.replace(/_/g, " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * FastAPI's `HTTPException(422, "Verifier must be different from the person
 * who entered the result")` arrives as a bare string. It is HealthDoc's own
 * sentence, so it is shown; a bare code is read as words. Anything carrying
 * an id, markup or a stack is not.
 */
function plainDetailMessage(code, payload) {
  // 413 and 415 are a file that is too large or of the wrong kind.
  if (![400, 404, 409, 413, 415, 422].includes(code)) return undefined;
  const text = typeof payload === "string" ? payload : payload && typeof payload === "object" && typeof payload.detail === "string" ? payload.detail : undefined;
  if (!text) return undefined;
  const trimmed = text.trim();
  const asCode = codeAsSentence(trimmed);
  if (asCode) return asCode;
  if (UUID_RE.test(trimmed) || /=|Keycloak|object storage|DETAIL:|psycopg|asyncpg/i.test(trimmed)) return undefined;
  if (!isPlainSentence(trimmed) || !/\s/.test(trimmed)) return undefined;
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Pydantic's own sentences, in the words of the person filling in the form. */
const VALIDATION_SENTENCES = [
  [/^Field required$/i, () => "is required"],
  [/^Input should be less than or equal to (-?[\d.]+)$/, (n) => `must be ${n} or less`],
  [/^Input should be greater than or equal to (-?[\d.]+)$/, (n) => `must be ${n} or more`],
  [/^Input should be less than (-?[\d.]+)$/, (n) => `must be less than ${n}`],
  [/^Input should be greater than (-?[\d.]+)$/, (n) => `must be more than ${n}`],
  [/^(?:String|List|Value) should have at least 1 (?:character|item)/, () => "is required"],
  [/^String should have at least (\d+) characters/, (n) => `needs at least ${n} characters`],
  [/^String should have at most (\d+) characters/, (n) => `can have at most ${n} characters`],
  [/^Input should be a valid integer/, () => "must be a whole number"],
  [/^Input should be a valid (?:number|decimal)/, () => "must be a number"],
  [/^Input should be a valid (date|datetime)/, (kind) => (kind === "date" ? "must be a valid date" : "must be a valid date and time")],
  [/^Input should be a valid UUID/, () => "must be chosen from the list"],
  [/^Input should be (?:a valid (?:string|boolean|list|dictionary)|None)/, () => "isn't filled in correctly"],
  [/^String should match pattern/, () => "isn't in the expected format"],
];

/** Five boxes were outlined and three were named (QA, 24 Dec 2026). */
const VALIDATION_SHOWN = 6;

const FIELD_UNITS = { cm: "cm", mm: "mm", kg: "kg", g: "g", ml: "mL", bpm: "beats a minute", pct: "%", c: "°C", days: "days", mmhg: "mmHg" };

/** Written in capitals on every form. */
const FIELD_CAPITALS = { bp: "BP", hb: "Hb", spo2: "SpO₂", lmp: "LMP", edd: "EDD", rch: "RCH", ifa: "IFA", mrp: "MRP", grn: "GRN", abha: "ABHA", uhid: "UHID" };

/** "fundal_height_cm" -> "fundal height (cm)", "bp_systolic" -> "BP systolic". */
function fieldName(raw) {
  const perDecilitre = /_g_dl$/.test(raw);
  const words = raw.replace(/_id$|_g_dl$/, "").split("_").map((word) => FIELD_CAPITALS[word] ?? word);
  if (perDecilitre) return `${words.join(" ")} (g/dL)`;
  const unit = words.length > 1 ? FIELD_UNITS[words[words.length - 1]] : undefined;
  return unit ? `${words.slice(0, -1).join(" ")} (${unit})` : words.join(" ");
}

function validationSummary(payload) {
  // api() hands over the envelope's `error.message`, which for a FastAPI 422
  // is the bare list; tests and older callers pass `{detail: [...]}`.
  const items = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray(payload.detail) ? payload.detail : null;
  if (!items) return undefined;
  const parts = [];
  for (const item of items.slice(0, VALIDATION_SHOWN)) {
    if (!item || typeof item !== "object") continue;
    const rawLoc = Array.isArray(item.loc) ? item.loc : [];
    // Pydantic @model_validator on a list element emits loc=["body", "items", 0]
    // with type="value_error" and a full clinical sentence (e.g. "Oral route is
    // not valid for 'INJ ACIVIR 500'"). Do not prepend the parent container name
    // ("Items: ...") onto an already self-contained sentence.
    const isListElementModelError =
      item.type === "value_error" &&
      rawLoc.length >= 2 &&
      typeof rawLoc[rawLoc.length - 1] === "number";
    const loc = isListElementModelError
      ? []
      : rawLoc.filter((part) => typeof part === "string" && part !== "body");
    const field = loc.length ? fieldName(loc[loc.length - 1]) : "";
    if (!item || typeof item.msg !== "string") {
      // Still name the field: "check the highlighted fields" with nothing
      // highlighted left people guessing (QA 17 Oct 2026).
      if (field) parts.push(`${field}: check this value`);
      continue;
    }
    const plain = VALIDATION_SENTENCES.map(([pattern, say]) => {
      const match = pattern.exec(item.msg);
      return match ? say(match[1]) : undefined;
    }).find(Boolean);
    if (plain) {
      parts.push(field ? `${field} ${plain}` : `A value ${plain}`);
      continue;
    }
    const reason = item.msg.replace(/^Value error, /, "").replace(/\b([a-z]+)_([a-z_]+)\b/g, (m) => m.replace(/_/g, " "));
    if (!isPlainSentence(reason)) {
      if (field) parts.push(`${field}: check this value`);
      continue;
    }
    parts.push(field ? `${field}: ${reason}` : reason);
  }
  if (!parts.length) return undefined;
  if (items.length > VALIDATION_SHOWN) parts.push(`${items.length - VALIDATION_SHOWN} more to correct`);
  const text = parts.join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;
}
