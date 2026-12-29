import assert from "node:assert/strict";
import test from "node:test";

import { userFacingApiError } from "../src/lib/api-error-policy.mjs";

test("structured validation payloads never become user-facing JSON", () => {
  const payload = {
    detail: [
      { type: "value_error", loc: ["body", "email"], input: "private@example.test" },
    ],
  };
  const message = userFacingApiError(422, payload);

  assert.equal(message, "Email: check this value.");
  assert.doesNotMatch(message, /private|loc|input|\{|\[/);
});

test("safe domain conflicts remain actionable", () => {
  assert.equal(
    userFacingApiError(409, { detail: { code: "self_approval" } }),
    "You cannot approve or reject your own request.",
  );
  assert.equal(
    userFacingApiError(503, "upstream database host db.internal refused connection"),
    "The service is temporarily unavailable. Try again shortly.",
  );
});

test("a duplicate ABHA bind is not presented as a stale record to reload", () => {
  const message = userFacingApiError(409, {
    code: "duplicate_abha",
    message: "This ABHA number is already linked to another patient",
  });
  assert.match(message, /already linked to another patient/);
  assert.doesNotMatch(message, /Reload|conflicts with the record/);
  assert.match(
    userFacingApiError(400, { code: "enrolment_consent_refused" }),
    /does not consent/,
  );
});

test("an ABDM rejection is not presented as a temporary outage or raw gateway text", () => {
  const message = userFacingApiError(502, {
    code: "abdm_rejected",
    message: "private-identifier private-otp upstream internal response",
  });
  assert.equal(message, "ABDM declined this request. Check the details before retrying; contact support if it continues.");
  assert.doesNotMatch(message, /private|temporarily unavailable|internal/);
  assert.equal(userFacingApiError(503), "The service is temporarily unavailable. Try again shortly.");
});

test("a licence that does not match its record says so, not 'highlighted fields'", () => {
  // Live, 3 Oct 2026: ABDM-1203 "The details provided by you do not match
  // against your documents details" reached the desk as the generic 400 copy.
  const message = userFacingApiError(400, { code: "abha_licence_rejected", message: "server text" });
  assert.match(message, /did not match these details to the driving licence record/);
  assert.match(message, /exactly as printed/);
  assert.doesNotMatch(message, /highlighted fields|server text/);
});

test("a server fault is not presented as a temporary outage", () => {
  for (const status of [500, 501]) {
    const message = userFacingApiError(status, "Traceback: private stack frame");
    assert.equal(message, "Something went wrong on the server. Report it to IT if it happens again.");
    assert.doesNotMatch(message, /temporarily|private|Traceback/);
  }
  for (const status of [502, 503, 504]) {
    assert.equal(userFacingApiError(status), "The service is temporarily unavailable. Try again shortly.");
  }
});

test("staff provisioning failures explain the remedy without hiding role denials", () => {
  for (const payload of [
    { code: "actor_not_provisioned", message: "PRIVATE-SUBJECT" },
    { detail: { code: "actor_not_provisioned", detail: "PRIVATE-SUBJECT" } },
    { code: 403, message: { code: "actor_not_provisioned", detail: "PRIVATE-SUBJECT" } },
  ]) {
    const message = userFacingApiError(403, payload);
    assert.match(message, /Sign-in succeeded.*staff profile.*administrator/);
    assert.doesNotMatch(message, /PRIVATE/);
  }
  assert.match(userFacingApiError(403, { code: "user_deactivated" }), /deactivated.*administrator/);
  for (const payload of [
    { code: "monitor_scope_missing", message: "No state or district has been granted to this account." },
    { detail: { code: "monitor_scope_missing", message: "PRIVATE-DETAIL" } },
  ]) {
    const scopeMsg = userFacingApiError(403, payload);
    assert.match(scopeMsg, /No state or district has been assigned.*superadmin/i);
    assert.doesNotMatch(scopeMsg, /PRIVATE|permission to perform this action/);
  }
  assert.equal(userFacingApiError(403, { detail: "Requires doctor role" }), "You do not have permission to perform this action.");
});

test("requester profile errors consistently describe all three registration fields", () => {
  const message = userFacingApiError(422, { code: "invalid_abdm_requester_profile" });
  assert.match(message, /registration number, identifier type and issuing registry URI/);
  assert.match(message, /all three/);
});

test("ABHA enrolment refusals name their cause instead of 'highlighted fields' or an outage", () => {
  // Live, 6 Oct 2026: a missing mobile, a refused mobile and a UIDAI outage
  // all reached the desk as the generic 400/503 copy.
  const cases = [
    // NHA's own words: VRFY_ABHA_304, CRT_ABHA_106 and CRT_ABHA_112.
    [400, "otp_rejected", /^Invalid OTP\. Please enter a valid OTP\./],
    [400, "abdm_auth_failed", /^Invalid OTP\. Please enter a valid OTP\./],
    [429, "otp_resend_exhausted", /^Maximum OTP resend attempts reached\. Please try again after 30 mins$/],
    [429, "otp_resend_too_soon", /Wait for the countdown/],
    [409, "abha_address_exists", /^ABHA address already exists\.$/],
    [400, "abha_address_none", /holds no address/],
    [422, "abha_mobile_required", /10-digit mobile number/],
    [400, "abha_mobile_rejected", /did not accept this mobile number/],
    [503, "aadhaar_service_unavailable", /Aadhaar \(UIDAI\) service/],
    [400, "abha_address_invalid", /not a valid ABHA address/],
  ];
  for (const [status, code, expected] of cases) {
    const message = userFacingApiError(status, { code, message: "server text 9876543210" });
    assert.match(message, expected);
    assert.doesNotMatch(message, /highlighted fields|temporarily unavailable|server text|9876543210/);
  }
  // Configuration faults share abdm_unavailable; it keeps the neutral copy.
  assert.equal(
    userFacingApiError(503, { code: "abdm_unavailable" }),
    "The service is temporarily unavailable. Try again shortly.",
  );
});

test("HealthDoc's own refusal reaches the screen instead of generic copy", () => {
  // QA 12 Oct 2026: both of these showed "check the highlighted fields" /
  // "reload and try again" while the server had said exactly what was wrong.
  assert.equal(
    userFacingApiError(422, { detail: { code: "date_out_of_range", message: "Choose a date from today to 60 days ahead" } }),
    "Choose a date from today to 60 days ahead",
  );
  assert.equal(
    userFacingApiError(409, { detail: { code: "too_many_open_requests", message: "You already have 3 requests waiting for the hospital" } }),
    "You already have 3 requests waiting for the hospital",
  );
});

test("text relayed from ABDM or shaped like data is still never shown", () => {
  assert.equal(
    userFacingApiError(409, { detail: { code: "abdm_link_failed", message: "upstream private text" } }),
    "This request conflicts with the record's current state. Reload and try again.",
  );
  assert.doesNotMatch(
    userFacingApiError(409, { detail: { code: "some_conflict", message: "row {'id': 'x'} locked" } }),
    /row|id|locked|\{/,
  );
  assert.doesNotMatch(userFacingApiError(500, { detail: { code: "x", message: "Plain words" } }), /Plain words/);
});

test("a model-level validation error names the rule, never the submitted value", () => {
  const message = userFacingApiError(422, { detail: [{
    type: "value_error", loc: ["body"], input: { full_name: "PRIVATE NAME" },
    msg: "Value error, guardian_name and guardian_relationship are required for a patient under 18",
  }] });
  assert.equal(message, "Guardian name and guardian relationship are required for a patient under 18.");
  assert.doesNotMatch(message, /PRIVATE/);
});

test("the bare 422 list api() passes is summarised, not replaced by generic copy", () => {
  // QA 17 Oct 2026: every pydantic refusal (ANC weight, birth weight, vitals)
  // read "check the highlighted fields" because api() passes error.message,
  // which is the list itself, and only {detail: [...]} was read.
  const message = userFacingApiError(422, [
    { type: "greater_than_equal", loc: ["body", "weight_kg"], msg: "Input should be greater than or equal to 20", input: 15 },
  ]);
  assert.equal(message, "Weight (kg) must be 20 or more.");
});

test("a code-only refusal is explained with its quantities, never its ids", () => {
  const message = userFacingApiError(422, {
    code: "insufficient_stock", prescription_item_id: "0b0e9c1e-7f7c-4a43-9d47-6c5bb1c0a111", requested: "9", short_by: "9",
  });
  assert.match(message, /Not enough stock: short by 9/);
  assert.doesNotMatch(message, /0b0e9c1e|highlighted/);
  assert.equal(userFacingApiError(422, { code: "invalid_performed_range" }), "Invalid performed range.");
});

test("HealthDoc's plain-string refusals are shown; ids and infrastructure text are not", () => {
  assert.equal(
    userFacingApiError(422, "Verifier must be different from the person who entered the result"),
    "Verifier must be different from the person who entered the result.",
  );
  assert.equal(userFacingApiError(404, "maintenance_log_not_found"), "Maintenance log not found.");
  assert.equal(
    userFacingApiError(404, "Patient 0b0e9c1e-7f7c-4a43-9d47-6c5bb1c0a111 not found."),
    "The requested record was not found.",
  );
  assert.equal(userFacingApiError(403, "Requires doctor role"), "You do not have permission to perform this action.");
  assert.equal(
    userFacingApiError(400, "Could not insert: DETAIL: Key (x)=(y) already exists"),
    "Please check the highlighted fields and try again.",
  );
});

test("list-element model validation errors omit the container 'Items:' prefix", () => {
  const payload = [
    {
      type: "value_error",
      loc: ["body", "items", 0],
      msg: "Value error, Oral route is not valid for 'INJ ACIVIR 500' — parenteral formulations cannot be prescribed orally",
      input: { medicine_name: "INJ ACIVIR 500", route: "oral" },
    },
  ];
  const message = userFacingApiError(422, payload);
  assert.equal(
    message,
    "Oral route is not valid for 'INJ ACIVIR 500' — parenteral formulations cannot be prescribed orally.",
  );
  assert.doesNotMatch(message, /^Items:/);

  // Field-level errors inside an item keep their field name.
  const fieldErr = userFacingApiError(422, [
    {
      type: "value_error",
      loc: ["body", "items", 0, "dosage"],
      msg: "Value error, include a unit (e.g. 500 mg)",
      input: "50",
    },
  ]);
  assert.equal(fieldErr, "Dosage: include a unit (e.g. 500 mg).");
});

test("duplicate admission order and duplicate prescription conflicts stay clear", () => {
  assert.equal(
    userFacingApiError(409, {
      code: "admission_order_already_pending",
      message: "Admission order already pending for this visit.",
    }),
    "Admission order already pending for this visit.",
  );
  assert.equal(
    userFacingApiError(409, { code: "admission_order_already_pending" }),
    "Admission order already pending for this visit.",
  );
  assert.equal(
    userFacingApiError(409, {
      code: "duplicate_prescription_medicine",
      message: "Dolo 650 is already prescribed on this visit.",
    }),
    "Dolo 650 is already prescribed on this visit.",
  );
});

test("bad_range and range_too_long show human-readable date range copy", () => {
  assert.equal(
    userFacingApiError(422, { code: "bad_range", message: "date_from is after date_to" }),
    "Start date must be on or before end date.",
  );
  assert.equal(
    userFacingApiError(422, { code: "range_too_long" }),
    "Select a date range of 31 days or fewer.",
  );
});

test("every refused box is named as the form names it", () => {
  const at = (field, msg) => ({ type: "range", loc: ["body", field], msg });
  assert.equal(
    userFacingApiError(422, [
      at("gestation_weeks", "Input should be less than or equal to 45"),
      at("weight_kg", "Input should be greater than or equal to 20"),
      at("bp_systolic", "Input should be less than or equal to 260"),
      at("bp_diastolic", "Input should be greater than or equal to 20"),
      at("hemoglobin_g_dl", "Input should be less than or equal to 22"),
    ]),
    "Gestation weeks must be 45 or less; weight (kg) must be 20 or more; BP systolic must be 260 or less; " +
      "BP diastolic must be 20 or more; hemoglobin (g/dL) must be 22 or less.",
  );
});
