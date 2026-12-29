import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, nodes, content, flush } from "./helpers/component-harness.mjs";
import { userFacingApiError } from "../src/lib/api-error-policy.mjs";
import { translate } from "./helpers/i18n-stub.mjs";

const formatAbha = compile(new URL("../src/lib/format-abha.ts", import.meta.url), {});

const { validateUserProfile } = compile(new URL("../src/features/admin/validation.ts", import.meta.url), {
  "./constants": {}, "./role-policy": {},
});
const labels = compile(new URL("../src/features/doctor/abdm/labels.ts", import.meta.url), {});
const staff = { full_name: "Synthetic Test Clinician", registration_number: "TEST-ONLY", registration_identifier_type: "REGNO1", registration_identifier_system: "https://registry.test" };

test("staff metadata must be complete and an explicit registry URI", () => {
  assert.deepEqual(validateUserProfile(staff), {});
  for (const field of ["registration_number", "registration_identifier_type", "registration_identifier_system"]) {
    assert.ok(validateUserProfile({ ...staff, [field]: null })[field]);
  }
  for (const system of ["registry.test", "javascript:alert(1)", "https://user:secret@registry.test", "https://registry.test?secret=1"]) {
    assert.ok(validateUserProfile({ ...staff, registration_identifier_system: system }).registration_identifier_system);
  }
  assert.deepEqual(validateUserProfile({ full_name: "Non-requesting staff" }), {});
});

test("missing requester errors are actionable without echoing professional or patient data", () => {
  const text = userFacingApiError(400, { code: "abdm_requester_required", message: "SECRET patient@sbx" });
  assert.match(text, /administrator.*registration/);
  assert.doesNotMatch(text, /SECRET|patient@sbx/);
});

for (const ready of [false, undefined, true]) {
  test(`workspace requester readiness ${ready} gates actual submission`, async (t) => {
    const priorDocument = globalThis.document, priorWindow = globalThis.window;
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    globalThis.window = { setInterval: () => 1, clearInterval() {} };
    t.after(() => { globalThis.document = priorDocument; globalThis.window = priorWindow; });
    const calls = [];
    const workspace = { patient_name: "Synthetic Patient", identity_verified: true, abha_address: "synthetic@sbx", requester_ready: ready, requests: [], next_offset: null };
    const ui = componentHarness((runtime) => compile(new URL("../src/features/doctor/abdm/AbdmWorkspace.tsx", import.meta.url), {
      ...runtime,
      "@/components/common/PageHeading": { PageHeading: ({ titleKey }) => ({ type: "h1", props: { children: translate(titleKey) } }) },
      "@/features/receptionist/api": { searchPatients: async () => ({ items: [{ id: "synthetic-patient", full_name: "Synthetic Patient", uhid: "TEST-ONLY" }] }) },
      "@/lib/api": { getUserFacingError: (_, fallback) => fallback, newIdempotencyKey: () => "test-key", formatDateTime: (iso) => iso },
      "./api": { HI_TYPES: ["WellnessRecord"], PURPOSES: ["CAREMGT", "PATRQT", "BTG"], loadWorkspace: async () => workspace, askConsent: async (...args) => { calls.push(args); }, askRecords: async () => assert.fail("Unexpected records request") },
      "./ExternalRecordViewer": { ExternalRecordViewer: "viewer" },
      "./DocumentSharing": { DocumentSharing: "sharing" }, "./labels": labels,
      "@/lib/dates": { localToday: () => "2026-12-28" }, "@/lib/format-abha": formatAbha, "@/lib/sex-label": { sexLabel: (_t, value) => value ?? "—" },
    }).AbdmWorkspace);
    let tree = ui.render({});
    const inputs = nodes(tree).filter((n) => n.type === "input");
    inputs[0].props.onChange({ target: { value: "Synthetic" } });
    inputs[1].props.onChange({ target: { value: "1990-01-01" } });
    tree = ui.render({});
    nodes(tree).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
    await flush();
    tree = ui.render({});
    nodes(tree).find((n) => n.type === "button" && content(n).includes("TEST-ONLY")).props.onClick();
    tree = ui.render({}); ui.effects(); await flush(); tree = ui.render({});
    const fieldset = nodes(tree).find((n) => n.type === "fieldset" && "disabled" in n.props);
    assert.equal(fieldset.props.disabled, ready !== true);
    if (ready !== true) assert.match(content(tree), /requester profile is incomplete/);
    const dateInputs = nodes(tree).filter((n) => n.type === "input" && n.props.type === "datetime-local");
    ["2026-01-01T00:00", "2026-01-02T00:00", "2099-01-01T00:00"].forEach((value, i) => dateInputs[i].props.onChange({ target: { value } }));
    nodes(tree).find((n) => n.type === "input" && n.props.type === "checkbox").props.onChange({ target: { checked: true } });
    const purpose = nodes(tree).find((n) => n.type === "select");
    assert.equal(purpose.props.value, "CAREMGT");
    purpose.props.onChange({ target: { value: "PATRQT" } });
    tree = ui.render({});
    // Invoke the handler even when the DOM fieldset is disabled: server/UI
    // business validation must not depend solely on a disabled button.
    nodes(tree).filter((n) => n.type === "form")[1].props.onSubmit({ preventDefault() {} });
    await flush();
    assert.equal(calls.length, ready === true ? 1 : 0);
    if (ready) {
      assert.deepEqual(calls[0][0].hi_types, ["WellnessRecord"]);
      assert.equal(calls[0][0].purpose_code, "PATRQT");
      assert.ok(!("requester" in calls[0][0]), "identity must come from the authenticated profile, not the browser");
    }
  });
}

const ASKED = {
  id: "request-1", delivery_status: "done", abha_address: "synthetic@sbx", purpose_code: "CAREMGT",
  requested_at: "2026-02-01T00:00:00Z", granted_at: null, status: "requested", status_at: "2026-02-01T00:00:00Z",
  hi_types: ["OPConsultation", "Prescription"], date_range_from: "2026-01-01T00:00:00Z",
  date_range_to: "2026-01-31T00:00:00Z", requested_expiry: "2026-03-01T00:00:00Z", artefacts: [], transfers: [],
};
const GRANT = {
  id: "grant-1", status: "granted", source_name: "Synthetic Hospital", hi_types: ["Prescription"],
  date_range_from: "2026-01-10T00:00:00Z", date_range_to: "2026-01-20T00:00:00Z", expires_at: "2026-02-15T00:00:00Z",
};

/** The consent list as shown for one request, using the real screen and texts. */
async function listed(t, request) {
  const priorDocument = globalThis.document, priorWindow = globalThis.window;
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  globalThis.window = { setInterval: () => 1, clearInterval() {} };
  t.after(() => { globalThis.document = priorDocument; globalThis.window = priorWindow; });
  const workspace = {
    patient_name: "Synthetic Patient", identity_verified: true, abha_address: "synthetic@sbx",
    abha_number: "12345678901234", requester_ready: true, requests: [request], next_offset: null,
  };
  const ui = componentHarness((runtime) => compile(new URL("../src/features/doctor/abdm/AbdmWorkspace.tsx", import.meta.url), {
    ...runtime,
    "@/components/common/PageHeading": { PageHeading: "heading" },
    "@/features/receptionist/api": { searchPatients: async () => ({ items: [{ id: "synthetic-patient", full_name: "Synthetic Patient", uhid: "TEST-ONLY" }] }) },
    "@/lib/api": { getUserFacingError: (_, fallback) => fallback, newIdempotencyKey: () => "test-key", formatDateTime: (iso) => iso.slice(0, 10) },
    "./api": { HI_TYPES: ["Prescription"], PURPOSES: ["CAREMGT"], loadWorkspace: async () => workspace, askConsent: async () => {}, askRecords: async () => {} },
    "./ExternalRecordViewer": { ExternalRecordViewer: "viewer" },
    "./DocumentSharing": { DocumentSharing: "sharing" }, "./labels": labels,
      "@/lib/dates": { localToday: () => "2026-12-28" }, "@/lib/format-abha": formatAbha, "@/lib/sex-label": { sexLabel: (_t, value) => value ?? "—" },
  }).AbdmWorkspace);
  let tree = ui.render({});
  const inputs = nodes(tree).filter((n) => n.type === "input");
  inputs[0].props.onChange({ target: { value: "Synthetic" } });
  inputs[1].props.onChange({ target: { value: "1990-01-01" } });
  tree = ui.render({});
  nodes(tree).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
  await flush();
  tree = ui.render({});
  nodes(tree).find((n) => n.type === "button" && content(n).includes("TEST-ONLY")).props.onClick();
  tree = ui.render({}); ui.effects(); await flush(); tree = ui.render({});
  const article = nodes(tree).find((n) => n.type === "article");
  const values = Object.fromEntries(
    nodes(nodes(article).find((n) => n.type === "dl")).filter((n) => n.type === "dt")
      .map((term, i) => [content(term), content(nodes(article).filter((n) => n.type === "dd")[i])]),
  );
  return { heading: content(nodes(article).find((n) => n.type === "h3")), values, text: content(article) };
}

test("a sent request lists every detail NHA checks, with its status and time", async (t) => {
  const { heading, values, text } = await listed(t, ASKED);
  assert.match(heading, /Requested.*2026-02-01/);
  assert.deepEqual(values, {
    "Patient": "Synthetic Patient", "ABHA number": "12-3456-7890-1234", "ABHA address": "synthetic@sbx",
    "Purpose of request": "Care Management", "Record types": "OP Consultation, Prescription",
    "Records from": "2026-01-01", "Records to": "2026-01-31", "Requested on": "2026-02-01", "Consent expires": "2026-03-01",
  });
  assert.doesNotMatch(text, /patient changed this request/);
});

test("a consent the patient edited shows what they granted and says so", async (t) => {
  const { heading, values, text } = await listed(t, {
    ...ASKED, status: "revoked", granted_at: "2026-02-02T00:00:00Z", status_at: "2026-02-03T00:00:00Z",
    artefacts: [{ ...GRANT, status: "revoked" }],
  });
  assert.match(heading, /Revoked.*2026-02-03/);
  assert.equal(values["Record types"], "Prescription");
  assert.deepEqual([values["Records from"], values["Records to"], values["Consent expires"], values["Granted on"]],
    ["2026-01-10", "2026-01-20", "2026-02-15", "2026-02-02"]);
  assert.match(text, /patient changed this request/);
  assert.match(text, /Synthetic Hospital: Revoked/);
});

test("a decision made before times were kept is not given an invented one", async (t) => {
  const { heading } = await listed(t, { ...ASKED, status: "denied", status_at: null });
  assert.match(heading, /Denied.*time not recorded/);
});

test("the search refuses a missing or future date of birth itself, without a browser bubble", async () => {
  const searches = [];
  const ui = componentHarness((runtime) => compile(new URL("../src/features/doctor/abdm/AbdmWorkspace.tsx", import.meta.url), {
    ...runtime,
    "@/components/common/PageHeading": { PageHeading: "heading" },
    "@/features/receptionist/api": { searchPatients: async (query) => { searches.push(query); return { items: [] }; } },
    "@/lib/api": { getUserFacingError: (_, fallback) => fallback, newIdempotencyKey: () => "k", formatDateTime: (iso) => iso },
    "./api": { HI_TYPES: [], PURPOSES: [] }, "./ExternalRecordViewer": {}, "./DocumentSharing": {}, "./labels": labels,
    "@/lib/dates": { localToday: () => "2026-12-28" }, "@/lib/format-abha": formatAbha, "@/lib/sex-label": {},
  }).AbdmWorkspace);
  const submit = async () => {
    const form = nodes(ui.render({})).find((n) => n.type === "form");
    assert.equal(form.props.noValidate, true);
    form.props.onSubmit({ preventDefault() {} }); await flush();
    return content(ui.render({}));
  };
  const fill = (index, value) => nodes(ui.render({})).filter((n) => n.type === "input")[index].props.onChange({ target: { value } });
  assert.match(await submit(), /Enter the patient’s name and date of birth/);
  fill(0, "Synthetic Patient"); fill(1, "2030-01-01");
  assert.match(await submit(), /can't be in the future/);
  assert.equal(searches.length, 0);
  fill(1, "2026-12-28");
  assert.match(await submit(), /No patient has this name/);
  assert.equal(searches.length, 1);
});
