import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import * as errorPolicy from "../src/lib/api-error-policy.mjs";

/** M1 VRFY_ABHA_301-308, 401-405 and CRT_ABHA_116 at the desk: choosing a
 * profile before the OTP, and a registration filled from the verified ABHA.
 * Synthetic people and transport; nothing leaves this process. */

const realTimers = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
test.after(() => Object.assign(globalThis, realTimers));

class TestApiError extends Error {
  constructor(code, message, payload) { super(message); this.code = code; this.payload = payload; }
}
const at = (path) => new URL(`../src/${path}`, import.meta.url);
const desk = (file) => at(`features/receptionist/${file}`);
const find = (tree, predicate) => nodes(tree).find(predicate);
const text = (tree) => content(tree).replace(/\s+/g, " ").trim();
const button = (tree, label) => find(tree, (n) => n.type === "button" && text(n).startsWith(label));
const alerts = (tree) => nodes(tree).filter((n) => n.props?.role === "alert").map(text).join(" ");
/** The shared dialog with its footer in the tree, so its buttons can be found. */
const Modal = ({ title, children, actions }) => ({ type: "dialog", props: { title, children: [children, actions] } });
const typed = (value) => ({ target: { value } });

const PROFILES = [
  { index: 0, abha_number: "91-****-****-3333", name: "As** Ku****", gender: "F" },
  { index: 1, abha_number: "91-****-****-4444", name: "Ra** Ku****", gender: "M" },
];
const OFFER = {
  ticket: "ticket-1", abha_number: "91111122223333", abha_address: "asha@sbx", name: "Asha Kumari", sex: "female",
  date_of_birth: "1990-02-14", year_of_birth: 1990, mobile: "9876543210", address: "12 Synthetic Lane",
  district: "SATARA", state: "MAHARASHTRA", state_code: "MH", pincode: "415001", photo: "data:image/jpeg;base64,/9j/",
  linked_charts: [], returning_charts: [],
};
const CHART = {
  patient_id: "patient-old", uhid: "DEV001-000042", thid: null, full_name: "Asha Kumari", sex: "female",
  dob: "1990-02-14", age_years: 36, mobile_masked: "******3210", address: "9 Old Lane, SATARA",
  abha_number: null, abha_address: null,
};
const LINKED = { linked: true, linked_patient_id: "patient-new", abha_number: "91111122223333", next_step: "complete" };
const verifiedAs = (offer) => ({ linked: false, linked_patient_id: null, next_step: "register", abha_number: "", registration: { ...OFFER, ...offer } });

/** The registration page's form with its real ABHA steps. */
function reception(stubs = {}) {
  const calls = [];
  const existing = [];
  let keys = 0;
  const impl = {
    getAbhaCaptcha: async () => ({ captcha_id: "c1", image: "data:image/png;base64,AA==" }),
    searchAbhaByMobile: async () => ({ session_id: "search-1", profiles: PROFILES }),
    requestAbhaProfileOtp: async () => ({ session_id: "search-1", masked_mobile: "OTP sent to ******3210", resends_remaining: 2 }),
    verifyAbhaLoginOtp: async () => verifiedAs({}),
    registerPatient: async (payload) => ({ ...payload, id: "patient-new", uhid: "DEV001-000099", age_years: 36, photo_file_id: null }),
    linkRegisteredAbha: async () => LINKED,
    ...stubs,
  };
  const api = Object.fromEntries(Object.entries(impl).map(([name, fn]) => [name, async (...args) => { calls.push({ name, args }); return fn(...args); }]));
  const h = componentHarness((runtime) => {
    const shared = {
      ...runtime,
      react: { ...runtime.react, useMemo: (compute) => compute(), useSyncExternalStore: (_subscribe, read) => read(), useId: () => "id" },
      "next/link": { default: "a" },
      "lucide-react": { Printer: "svg", ChevronDown: "svg", ChevronRight: "svg" },
      "@/components/ui/Modal": { Modal },
      "@/lib/api": { ApiError: TestApiError, newIdempotencyKey: () => `key-${++keys}` },
      "@/lib/api-error-policy.mjs": errorPolicy,
      "@/lib/dates": compile(at("lib/dates.ts"), {}),
      "@/lib/sex-label": compile(at("lib/sex-label.ts"), {}),
      "@/components/ui/PatientAvatar": { PatientAvatar: () => null },
      "./api": api,
      "./patientValidation": compile(desk("patientValidation.ts"), {}),
      "./StartVisit": { StartVisit: () => null },
      "./PatientCardModal": { PatientCardModal: () => null },
      "./AbhaIdentityPanel": { AbhaIdentityPanel: ({ patient, linkedAbha }) => ({ type: "abha-panel", props: { patient, linkedAbha } }) },
    };
    shared["@/lib/useRetryKey"] = compile(at("lib/useRetryKey.ts"), shared);
    shared["./BirthField"] = compile(desk("BirthField.tsx"), shared);
    shared["./ageText"] = compile(desk("ageText.ts"), shared);
    shared["./relationships"] = compile(desk("relationships.ts"), shared);
    shared["./useDeskRequest"] = compile(desk("useDeskRequest.ts"), shared);
    shared["./OtpResend"] = compile(desk("OtpResend.tsx"), shared);
    shared["./AbhaLogin"] = compile(desk("AbhaLogin.tsx"), shared);
    shared["./AbhaRegistrationStart"] = compile(desk("AbhaRegistrationStart.tsx"), shared);
    return compile(desk("RegistrationForm.tsx"), shared).RegistrationForm;
  });
  const props = { open: true, onClose() {}, onBack() {}, onAnother() {}, onExisting: (patient, linked) => existing.push({ patient, linked }) };
  const render = () => { const tree = h.render(props); h.effects(); return tree; };
  const settle = async () => { render(); await flush(); return render(); };
  const press = async (label) => {
    const target = button(render(), label);
    assert.ok(target, `no "${label}" button`);
    assert.notEqual(target.props.disabled, true, `"${label}" is disabled`);
    void target.props.onClick();
    await flush();
    return settle();
  };
  const called = (name) => calls.filter((c) => c.name === name).map((c) => c.args);
  return { calls, called, existing, render, settle, press };
}
const labelled = (tree, label) => {
  const wrap = nodes(tree).filter((n) => n.type === "label" && text(n).startsWith(label)).at(-1);
  return find(wrap, (n) => n.type === "input" || n.type === "select")?.props;
};
const captcha = (tree) => find(tree, (n) => n.props?.name === "captcha_answer").props;

async function atTheSearch(d, mobile = "9876543210") {
  await d.press("Fill from ABHA");
  let tree = await d.press("Communication mobile");
  labelled(tree, "Communication mobile").onChange(typed(mobile));
  captcha(d.render()).onChange(typed("ab3cd"));
}
async function verified(d) {
  await atTheSearch(d);
  let tree = await d.press("Find ABHA profiles");
  find(tree, (n) => n.props?.name === "abha-profile" && n.props.value === 0).props.onChange();
  tree = await d.press("Send OTP");
  labelled(tree, "OTP").onChange(typed("123456"));
  return d.press("Verify OTP");
}
async function register(d) {
  const form = find(d.render(), (n) => n.type === "form");
  void form.props.onSubmit({ preventDefault() {} });
  await flush();
  return d.settle();
}

test("an invalid mobile is refused in NHA's words and nothing is searched", async () => {
  for (const bad of ["", "98765", "98765432101", "98765abcde", "98765@4321", "1234567890"]) {
    const d = reception();
    await atTheSearch(d, bad);
    const tree = await d.press("Find ABHA profiles");
    assert.match(alerts(tree), /Please enter a valid mobile number/i, bad);
    assert.equal(d.called("searchAbhaByMobile").length, 0, bad);
  }
});

test("the profiles are listed masked, and no OTP goes out before one is chosen", async () => {
  const d = reception();
  await atTheSearch(d);
  let tree = await d.press("Find ABHA profiles");
  assert.deepEqual(d.called("searchAbhaByMobile")[0].slice(0, 3), [null, "9876543210", { captcha_id: "c1", captcha_answer: "AB3CD" }]);
  for (const shown of ["91-****-****-3333", "As** Ku****", "Female", "91-****-****-4444", "Male"]) assert.ok(text(tree).includes(shown), shown);
  assert.equal(nodes(tree).filter((n) => n.props?.name === "abha-profile" && n.props.checked).length, 0);
  tree = await d.press("Send OTP");
  assert.match(alerts(tree), /Choose the patient's ABHA profile/);
  assert.equal(d.called("requestAbhaProfileOtp").length, 0);

  find(tree, (n) => n.props?.name === "abha-profile" && n.props.value === 1).props.onChange();
  tree = await d.press("Send OTP");
  assert.deepEqual(d.called("requestAbhaProfileOtp")[0].slice(0, 2), ["search-1", 1]);
  assert.match(text(tree), /91-\*{4}-\*{4}-4444/, "the chosen profile stays on the OTP screen");
  assert.doesNotMatch(text(tree), /3333/, "the others do not");
});

test("a mobile without an ABHA offers a new one and never shows an OTP step", async () => {
  const message = "ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.";
  const d = reception({ searchAbhaByMobile: async () => { throw new TestApiError(404, message, { code: "abha_not_found_for_mobile" }); } });
  await atTheSearch(d);
  let tree = await d.press("Find ABHA profiles");
  assert.ok(alerts(tree).includes(message));
  assert.equal(button(tree, "Send OTP"), undefined);
  assert.equal(button(tree, "Verify OTP"), undefined);
  tree = await d.press("Create a new ABHA");
  assert.match(text(tree), /Register the patient first\. You can create the ABHA on the next screen/);
  assert.equal(labelled(tree, "Full name").disabled, false);
});

test("an Aadhaar number of the wrong length is refused before a request", async () => {
  const d = reception({ requestAbhaLoginOtp: async () => { throw new Error("must not be sent"); } });
  await d.press("Fill from ABHA");
  const tree = await d.press("OTP through Aadhaar");
  labelled(tree, "Aadhaar number").onChange(typed("99998888777"));
  assert.match(alerts(await d.press("Send OTP")), /Aadhaar Number is not valid/i);
  assert.equal(d.called("requestAbhaLoginOtp").length, 0);
});

test("a wrong OTP keeps the chosen profile and the session", async () => {
  const d = reception({ verifyAbhaLoginOtp: async () => { throw new TestApiError(400, "Invalid OTP. Please enter a valid OTP.", { code: "otp_rejected" }); } });
  const tree = await verified(d);
  assert.match(alerts(tree), /Invalid OTP\. Please enter a valid OTP\./);
  assert.equal(labelled(tree, "OTP").value, "");
  assert.match(text(tree), /91-\*{4}-\*{4}-3333/);
  assert.ok(button(tree, "Resend OTP"));
});

test("one of several accounts can be chosen after the OTP", async () => {
  const d = reception({
    requestAbhaLoginOtp: async () => ({ session_id: "login-1", masked_mobile: null, resends_remaining: 2 }),
    verifyAbhaLoginOtp: async () => ({
      linked: false, linked_patient_id: null, next_step: "account_select", session_id: "login-1", abha_number: "",
      accounts: [{ abha_number: "91-1111-2222-3333", name: "Asha Kumari" }, { abha_number: "91-1111-2222-4444", name: "Ravi Kumar" }],
    }),
    selectAbhaLoginAccount: async () => verifiedAs({}),
  });
  let tree = await d.press("Fill from ABHA");
  labelled(tree, "ABHA number").onChange(typed("91-1111-2222-3333"));
  // The form below has its own "ABHA number"; the login's is the first.
  find(tree, (n) => n.type === "input").props.onChange(typed("91-1111-2222-3333"));
  tree = await d.press("Send OTP");
  labelled(tree, "OTP").onChange(typed("123456"));
  tree = await d.press("Verify OTP");
  assert.match(text(tree), /Ravi Kumar/);
  assert.equal(alerts(tree), "");
  find(tree, (n) => n.props?.name === "abha-account" && n.props.value === "91-1111-2222-3333").props.onChange();
  tree = await d.press("Use selected account");
  assert.deepEqual(d.called("selectAbhaLoginAccount")[0].slice(0, 3), [null, "login-1", "91-1111-2222-3333"]);
  assert.equal(labelled(tree, "Full name").value, "Asha Kumari");
});

test("the verified ABHA fills the form, locks who the person is, and is linked after registration", async () => {
  const d = reception();
  let tree = await verified(d);
  for (const shown of ["91111122223333", "asha@sbx", "12 Synthetic Lane", "SATARA", "MAHARASHTRA", "Female"]) assert.ok(text(tree).includes(shown), shown);
  assert.equal(find(tree, (n) => n.type === "img").props.src, OFFER.photo);
  const field = (label) => labelled(tree, label);
  const dob = find(tree, (n) => n.type === "input" && n.props.type === "date").props;
  assert.deepEqual([field("Full name").value, field("Sex").value, dob.value], ["Asha Kumari", "female", "1990-02-14"]);
  assert.deepEqual([field("Full name").disabled, field("Sex").disabled, dob.disabled], [true, true, true]);
  for (const [label, value] of [["Mobile", "9876543210"], ["District", "SATARA"], ["State", "MH"], ["Pincode", "415001"]]) {
    assert.equal(field(label).value, value, label);
    assert.notEqual(field(label).disabled, true, `${label} stays editable`);
  }
  field("District").onChange(typed("PUNE"));

  tree = await register(d);
  const [payload] = d.called("registerPatient")[0];
  assert.deepEqual(
    [payload.full_name, payload.sex, payload.dob, payload.mobile, payload.abha_number, payload.district, payload.state_code],
    ["Asha Kumari", "female", "1990-02-14", "+919876543210", "91111122223333", "PUNE", "MH"],
  );
  assert.deepEqual(d.called("linkRegisteredAbha")[0].slice(0, 2), ["ticket-1", "patient-new"]);
  assert.deepEqual(find(tree, (n) => n.type === "abha-panel").props.linkedAbha, LINKED);
});

test("only what ABDM gave is locked: a year of birth, no gender, a masked mobile, a name we cannot store", async () => {
  const d = reception({ verifyAbhaLoginOtp: async () => verifiedAs({ date_of_birth: null, year_of_birth: 1990, sex: null, mobile: "******3210", name: "4567" }) });
  const tree = await verified(d);
  const age = find(tree, (n) => n.type === "input" && n.props.type === "number").props;
  assert.equal(age.value, String(new Date().getFullYear() - 1990));
  assert.equal(age.disabled, true);
  assert.equal(labelled(tree, "Sex").disabled, false);
  assert.equal(labelled(tree, "Full name").disabled, false);
  assert.equal(labelled(tree, "Mobile").value, "", "a masked mobile is not a number to store");
});

test("removing the ABHA empties and unlocks the form, and nothing is linked", async () => {
  const d = reception();
  await verified(d);
  const tree = await d.press("Remove this ABHA");
  assert.equal(labelled(tree, "Full name").value, "");
  assert.equal(labelled(tree, "Full name").disabled, false);
  assert.doesNotMatch(text(tree), /91111122223333/);
  assert.equal(d.called("linkRegisteredAbha").length, 0);
});

test("an ABHA that a chart already holds shows both sides and cannot be registered again", async () => {
  const d = reception({ verifyAbhaLoginOtp: async () => verifiedAs({ linked_charts: [{ ...CHART, abha_number: "91111122223333" }] }) });
  const tree = await verified(d);
  assert.match(alerts(tree), /This ABHA profile is already linked to HMIS Beneficiary ID DEV001-000042/);
  for (const shown of ["12 Synthetic Lane, SATARA, MAHARASHTRA, 415001", "9 Old Lane, SATARA", "******3210"]) assert.ok(text(tree).includes(shown), shown);
  assert.equal(text(tree).split("91111122223333").length, 3, "the ABHA number stands on both sides");
  assert.equal(text(tree).split("14 Feb 1990").length, 3);
  assert.equal(find(tree, (n) => n.type === "form"), undefined, "no second registration");
  assert.equal(button(tree, "Different person"), undefined);
  await d.press("Use this patient");
  assert.equal(d.existing[0].patient.id, "patient-old");
  assert.equal(d.existing[0].linked, null);
  assert.equal(d.called("linkRegisteredAbha").length, 0);
});

test("a returning patient is linked to their chart, and a lost answer is retried under the same key", async () => {
  let lost = true;
  const d = reception({
    verifyAbhaLoginOtp: async () => verifiedAs({ returning_charts: [CHART] }),
    linkRegisteredAbha: async () => { if (lost) { lost = false; throw new Error("network"); } return LINKED; },
  });
  let tree = await verified(d);
  assert.match(alerts(tree), /may already be registered here/);
  assert.equal(find(tree, (n) => n.type === "form"), undefined);
  tree = await d.press("Link the ABHA to this record");
  assert.match(alerts(tree), /could not be linked\. Try again/);
  await d.press("Link the ABHA to this record");
  const [first, second] = d.called("linkRegisteredAbha");
  assert.deepEqual(first.slice(0, 2), ["ticket-1", "patient-old"]);
  assert.deepEqual(second, first);
  assert.deepEqual(d.existing[0].linked, LINKED);
  assert.equal(d.called("registerPatient").length, 0);
});

test("the desk may say the matching chart is someone else", async () => {
  const d = reception({ verifyAbhaLoginOtp: async () => verifiedAs({ returning_charts: [CHART] }) });
  await verified(d);
  const tree = await d.press("Different person, register as new");
  assert.equal(labelled(tree, "Full name").value, "Asha Kumari");
  assert.equal(d.existing.length, 0);
});

test("a link that fails after registration keeps the patient: retried if lost, verified again if refused", async () => {
  const answers = [new Error("network"), new TestApiError(503, "The service is not available."), null];
  const d = reception({ linkRegisteredAbha: async () => { const refusal = answers.shift(); if (refusal) throw refusal; return LINKED; } });
  await verified(d);
  let tree = await register(d);
  assert.match(alerts(tree), /The patient is registered\. The ABHA was not linked/);
  assert.equal(find(tree, (n) => n.type === "abha-panel"), undefined);
  await d.press("Retry");
  tree = await d.press("Retry");
  assert.equal(new Set(d.called("linkRegisteredAbha").map((args) => args[2])).size, 1, "one key for one link");
  assert.equal(d.called("registerPatient").length, 1);
  assert.deepEqual(find(tree, (n) => n.type === "abha-panel").props.linkedAbha, LINKED);

  const refused = reception({ linkRegisteredAbha: async () => { throw new TestApiError(404, "The ABHA verification has expired.", { code: "abha_verification_expired" }); } });
  await verified(refused);
  tree = await register(refused);
  assert.match(alerts(tree), /The ABHA verification has expired/);
  assert.equal(button(tree, "Retry"), undefined);
  assert.equal(find(tree, (n) => n.type === "abha-panel").props.linkedAbha, null);
});
