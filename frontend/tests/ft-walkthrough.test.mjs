import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import { translate } from "./helpers/i18n-stub.mjs";

/** Points found by working through every role like a functional tester, December 2026. */

const source = (path) => new URL(`../src/${path}`, import.meta.url);
const resultRows = compile(source("features/lab/result-rows.ts"), {});
const jsx = (type, props, key) => ({ type, props, key });
const jsxRuntime = { jsx, jsxs: jsx, Fragment: "fragment" };
const field = (tree, label) => nodes(tree).find((node) => node.props?.["aria-label"] === label);
const button = (tree, label) => nodes(tree).find((node) => node.type === "button" && content(node).trim() === label);

test("a typed result keeps numbers, units and the zeros the bench typed", () => {
  const { data } = resultRows.typedRowsToResult([
    { name: "Haemoglobin", value: "10.8", unit: "g/dL", range: "12-15" },
    { name: "Widal", value: "negative", unit: "", range: "" },
    { name: "TSH", value: "0.50", unit: "", range: "" },
    { name: "", value: "", unit: "", range: "" },
  ]);
  assert.deepEqual(data, {
    Haemoglobin: { value: 10.8, unit: "g/dL", reference_range: "12-15" },
    Widal: "negative",
    TSH: "0.50",
  });
  const rows = resultRows.plainResultRows({ ...data, _evaluations: [] });
  assert.deepEqual(rows.map((row) => [row.name, row.value, row.unit]), [
    ["Haemoglobin", "10.8", "g/dL"], ["Widal", "negative", null], ["TSH", "0.50", null],
  ]);
});

test("a typed result with a gap or the same parameter twice is refused with a reason", () => {
  const row = (name, value) => ({ name, value, unit: "", range: "" });
  assert.equal(resultRows.typedRowsToResult([row("", "")]).problem, "none");
  assert.equal(resultRows.typedRowsToResult([row("Hb", "")]).problem, "incomplete");
  assert.equal(resultRows.typedRowsToResult([row("Hb", "1"), row("hb", "2")]).problem, "duplicate");
  assert.equal(resultRows.typedRowsToResult([row("_evaluations", "1")]).problem, "reserved");
});

test("the lab enters a result without a template as name and value, never as JSON", async () => {
  const saved = [];
  const ui = componentHarness((runtime) => compile(source("features/lab/components/PlainResultForm.tsx"), {
    ...runtime, "../result-rows": resultRows,
  }).PlainResultForm);
  const props = { testName: "Widal", submitLabel: "Save", busy: false, onSubmit: async (...args) => { saved.push(args); } };
  const submit = () => nodes(ui.render(props)).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });

  assert.equal(field(ui.render(props), "Parameter, row 1").props.value, "Widal");
  await submit();
  assert.match(content(ui.render(props)), new RegExp(translate("lab.plain.errIncomplete").slice(0, 20)));
  assert.equal(saved.length, 0);
  field(ui.render(props), "Value, row 1").props.onChange({ target: { value: "1:160" } });
  await submit();
  assert.deepEqual(saved, [[{ Widal: "1:160" }, ""]]);
});

const portalBody = compile(source("features/patientPortal/components/PortalDocumentBody.tsx"), {
  "react/jsx-runtime": jsxRuntime,
  "@/lib/api": { formatDateTime: String },
  "@/lib/dates": { formatDate: String },
  "@/features/doctor/lib/formatters": {
    frequencyLabel: (value) => ({ OD: "once daily" })[value] ?? value,
    routeLabel: (value) => ({ oral: "Oral" })[value] ?? value,
  },
  "@/features/lab/components/ResultRowsTable": compile(source("features/lab/components/ResultRowsTable.tsx"), {
    "react/jsx-runtime": jsxRuntime,
  }),
});
const shownDocument = (document_type, body) => {
  const ui = componentHarness(() => portalBody.PortalDocumentBody);
  return content(ui.render({ document: { document_type, title: "Document", content: body } }));
};

test("the patient portal fills no gap with sample text", () => {
  const prescription = shownDocument("prescription", { items: [{ medicine_name: "Synthetic medicine", dosage: "1 tab" }] });
  assert.match(prescription, /Synthetic medicine/);
  assert.doesNotMatch(prescription, /5 days|After food|Oral/);
  // A patient reads "once daily", not the code the doctor picked.
  assert.match(shownDocument("prescription", { items: [{ medicine_name: "Synthetic medicine", frequency: "OD", route: "oral" }] }), /Oral.*once daily/s);
  const lab = shownDocument("lab_report", { rows: [{ name: "Haemoglobin", value: "6.1", unit: "g/dL", reference_range: null, flag: "critical_low" }] });
  assert.match(lab, /6\.1/);
  assert.match(lab, new RegExp(translate("lab.flag.criticalLow")));
  assert.doesNotMatch(lab, /\bNormal\b(?! range)/);
  const discharge = shownDocument("discharge_summary", {});
  assert.match(discharge, new RegExp(translate("patientPortal.documents.notRecorded")));
  assert.doesNotMatch(discharge, /managed conservatively|after 7 days/i);
  const imaging = shownDocument("radiology", { modality: "xray" });
  assert.doesNotMatch(imaging, /No acute abnormality/i);
});

test("a second dose within the hour is asked about, and goes through once confirmed", async () => {
  class ApiError extends Error { constructor(code, payload) { super("refused"); this.code = code; this.payload = payload; } }
  const sent = [];
  const ui = componentHarness((runtime) => compile(source("features/nurse/components/MedicationAdministrationModal.tsx"), {
    ...runtime,
    "@/lib/api": {
      ApiError, formatDateTime: String, newIdempotencyKey: () => "key",
      api: async (_path, init) => {
        const body = JSON.parse(init.body);
        sent.push(body);
        if (!body.confirm_repeat) throw new ApiError(409, { detail: { code: "dose_recently_given", given_at: "10:05" } });
      },
    },
    "@/lib/api-error-policy.mjs": { apiErrorCode: (payload) => payload.detail.code },
    "@/features/doctor/components/PatientAllergyBanner": { PatientAllergyBanner: "allergies" },
    "@/lib/dates": { localDateTimeNow: () => "2026-12-29T10:30" },
    "@/lib/i18n": { useLocale: () => ({ t: (key, vars) => translate(key, undefined, vars) }), translate },
    "@/components/ui/toast": { toast: { success() {} } },
  }).default);
  let done = 0;
  const props = {
    isOpen: true, onClose() {}, onSuccess: () => { done += 1; }, admissionId: "admission", patientId: "patient",
    prescriptionItems: [{ id: "item", medicine_name: "Synthetic medicine", dosage: "1 tab", route: "oral", status: "active" }],
  };
  ui.render(props); ui.effects();
  assert.ok(nodes(ui.render(props)).some((node) => node.type === "allergies" && node.props.patientId === "patient"));
  const submit = () => nodes(ui.render(props)).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  await submit();
  let tree = ui.render(props);
  assert.match(content(tree), /10:05/);
  const save = () => nodes(ui.render(props)).find((node) => node.type === "button" && node.props.type === "submit");
  assert.equal(save().props.disabled, true);
  nodes(tree).find((node) => node.type === "input" && node.props.type === "checkbox").props.onChange({ target: { checked: true } });
  assert.equal(save().props.disabled, false);
  await submit();
  assert.deepEqual(sent.map((body) => body.confirm_repeat), [false, true]);
  assert.equal(done, 1);
  // "Entered by mistake" is for corrections only.
  assert.ok(!nodes(tree).some((node) => node.type === "option" && node.props.value === "entered_in_error"));
});

test("the bed board names the ward when it shows several, whose bed numbers repeat", () => {
  const ui = componentHarness((runtime) => compile(source("components/BedGrid/BedGrid.tsx"), {
    ...runtime,
    "./constants": { BED_STATUS_STYLES: {} },
    "./BedGrid.types": { BED_STATUS_LABELS: { vacant: "Vacant" } },
  }).default);
  const beds = [
    { bed_id: "b", bed_number: "1", status: "vacant", occupant: null, ward_id: "w2" },
    { bed_id: "a", bed_number: "1", status: "vacant", occupant: null, ward_id: "w1" },
  ];
  assert.match(content(ui.render({ beds, wardNames: { w1: "General A", w2: "ICU" } })), /General A.*ICU/s);
  assert.doesNotMatch(content(ui.render({ beds })), /General A|ICU/);
});

test("emergency patients reach the doctor most urgent first, untriaged before urgent", () => {
  const { byUrgency } = compile(source("features/emergency/api.ts"), { "@/lib/api": {} });
  const patient = (name, acuity_level, arrival_time) => ({ name, acuity_level, arrival_time });
  const order = [
    patient("routine", "non_urgent", "2026-12-29T08:00:00Z"),
    patient("not triaged", null, "2026-12-29T10:00:00Z"),
    patient("urgent", "urgent", "2026-12-29T09:00:00Z"),
    patient("emergent later", "emergent", "2026-12-29T09:30:00Z"),
    patient("emergent first", "emergent", "2026-12-29T09:10:00Z"),
    patient("resuscitation", "resuscitation", "2026-12-29T10:30:00Z"),
  ].sort(byUrgency).map((row) => row.name);
  assert.deepEqual(order, ["resuscitation", "emergent first", "emergent later", "not triaged", "urgent", "routine"]);
});

test("a saved prescription can still be printed, without its cancelled medicines", (t) => {
  let printed = 0;
  let afterPrint;
  const prior = globalThis.window;
  globalThis.window = {
    print: () => { printed += 1; },
    addEventListener: (_type, handler) => { afterPrint = handler; }, removeEventListener() {},
  };
  t.after(() => { globalThis.window = prior; });
  const ui = componentHarness((runtime) => {
    const react = { ...runtime.react, default: runtime.react };
    return compile(source("features/doctor/components/SavedPrescriptions.tsx"), {
      ...runtime, react,
      "@mui/material/Box": { default: "div" }, "@mui/material/Stack": { default: "div" }, "@mui/material/Typography": { default: "p" },
      "@/components/ui/Button": { Button: "button" },
      "@/features/session/useCurrentUser": { useCurrentUser: () => ({ user: { facility: { name: "Synthetic Hospital" } } }) },
      "@/styles/theme": { meridian: {} }, "../panelSx": { doctorButtonSx: {} }, "../prescription-print.css": {},
      "../hooks/usePrescriberRegistration": { usePrescriberRegistration: () => "REG-1" },
      "../lib/formatters": { formatDateTime: String, frequencyLabel: String, routeLabel: String },
      "./PrescriptionPrintView": { PrescriptionPrintView: "print-view" },
    }).SavedPrescriptions;
  });
  const item = (id, status) => ({ id, status, medicine_name: `Medicine ${id}`, dosage: "1 tab", frequency: "TDS", duration_days: 5, route: "oral", instructions: null });
  const props = {
    context: { provider_name: "Dr Synthetic" },
    prescriptions: [{ id: "rx", created_at: "2026-12-29", notes: null, items: [item("1", "active"), item("2", "cancelled")] }],
  };
  button(ui.render(props), "Print / PDF").props.onClick();
  const view = nodes(ui.render(props)).find((node) => node.type === "print-view");
  assert.deepEqual(view.props.items.map((row) => row.medicine_name), ["Medicine 1"]);
  assert.equal(view.props.registration, "REG-1");
  assert.equal(view.props.facilityName, "Synthetic Hospital");
  ui.effects();
  assert.equal(printed, 1);
  afterPrint();
  assert.ok(!nodes(ui.render(props)).some((node) => node.type === "print-view"));
});

test("a data-protection complaint is recorded for a chosen patient with an answer date", async () => {
  const sent = [];
  let savedWith;
  const labels = compile(source("features/dpdp/labels.ts"), {});
  const ui = componentHarness((runtime) => compile(source("features/dpdp/GrievanceForm.tsx"), {
    ...runtime,
    "@/lib/api": { getUserFacingError: (_reason, fallback) => fallback, newIdempotencyKey: () => `key-${sent.length}` },
    "@/features/appointments/components/AppointmentPatientPicker": { AppointmentPatientPicker: "picker" },
    "./api": { raiseGrievance: async (...args) => { sent.push(args); return { id: "grievance" }; } },
    "./labels": labels,
    "@/lib/dates": { localToday: () => "2026-12-29" },
  }).GrievanceForm);
  const props = { onSaved: (row) => { savedWith = row; }, onCancel() {} };
  const all = () => nodes(ui.render(props));
  const submit = () => all().find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  await submit();
  assert.equal(sent.length, 0);
  assert.match(content(ui.render(props)), new RegExp(translate("dpdp.grievanceMissing").slice(0, 15)));
  all().find((node) => node.type === "picker").props.onChange({ id: "patient" });
  const kind = Object.keys(labels.GRIEVANCE_TYPE_KEYS)[0];
  all().find((node) => node.type === "select").props.onChange({ target: { value: kind } });
  all().find((node) => node.type === "textarea").props.onChange({ target: { value: " Record seen by others " } });
  await submit(); await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].patient_id, "patient");
  assert.equal(sent[0][0].grievance_type, kind);
  assert.equal(sent[0][0].description, "Record seen by others");
  assert.deepEqual(savedWith, { id: "grievance" });
});

test("ABHA numbers are shown as on the card", () => {
  const { formatAbhaNumber } = compile(source("lib/format-abha.ts"), {});
  assert.equal(formatAbhaNumber("91123456789012"), "91-1234-5678-9012");
  assert.equal(formatAbhaNumber("91-1234-5678-9012"), "91-1234-5678-9012");
});

test("a ward confirms exactly the open points the discharge form lists, read when it is about to send", async () => {
  const values = { discharge_type: "discharged", discharge_summary: "Well" };
  const plain = { default: "field" };
  const checks = [
    { doctor_decision_required: true, doctor_decision: null, open_checklist_items: [], bill_status: "unpaid" },
    { doctor_decision_required: true, doctor_decision: null, open_checklist_items: ["Remove cannula"], bill_status: "settled" },
  ];
  const sent = [];
  let asked = 0;
  const ui = componentHarness((runtime) => compile(source("features/ipd/components/DischargeForm/DischargeForm.tsx"), {
    ...runtime,
    "react-hook-form": {
      useForm: () => ({
        register: () => ({}), reset() {}, control: {}, formState: { errors: {} },
        handleSubmit: (send) => () => send(values),
      }),
      useWatch: ({ name }) => values[name],
    },
    "@hookform/resolvers/zod": { zodResolver: () => undefined },
    "@/components/forms/FormSection": { default: "section" },
    "@/components/forms/SelectField": plain, "@/components/forms/DateTimeField": plain,
    "@/components/forms/TextAreaField": plain, "@/components/forms/FormActions": plain,
    "@/components/forms/TextField": plain,
    "./constants": { DEFAULT_VALUES: {}, DISCHARGE_TYPE_LABELS: {} },
    "./validation": { addDischargeSchema: {}, DISCHARGE_TYPES: [] },
    "@/features/ipd/api/ipd": { getDischargeCheck: async () => checks[asked++] },
    "@/lib/api": { formatDateTime: String },
    "@/lib/dates": { localDateTimeNow: () => "2026-12-29T10:00" },
  }).default);
  const refusals = [{ ok: false, code: "checklist_incomplete", message: "1 mandatory step is open" }, { ok: true }];
  const props = { admissionId: "a", onReset() {}, onSubmit: async (body) => { sent.push(body); return refusals.shift(); } };
  const shown = () => ui.render(props);
  const submit = () => nodes(shown()).find((node) => node.type === "form").props.onSubmit();
  const tick = () => nodes(shown()).find((node) => node.props?.type === "checkbox").props.onChange({ target: { checked: true } });

  shown();
  assert.equal(asked, 0);
  await submit();
  assert.ok(content(shown()).includes(translate("ipd.dischargeCheck.noDecision")));
  await submit();
  assert.equal(sent.length, 0, "nothing is sent before the ward confirms");
  tick();
  await submit();
  assert.equal(sent[0].acknowledge_no_doctor_decision, true);
  assert.equal(sent[0].acknowledge_incomplete_checklist, undefined, "the checklist was not shown as open");

  // The checklist step was added meanwhile: it is listed now and needs its own yes.
  assert.match(content(shown()), /Remove cannula/);
  await submit();
  assert.equal(sent.length, 1);
  tick();
  await submit();
  assert.equal(sent[1].acknowledge_incomplete_checklist, true);
});

test("on a ward round the doctor sends the patient home or on, and is never offered another bed", () => {
  const panel = componentHarness((runtime) => compile(source("features/ipd/components/ClinicalDispositionPanel.tsx"), {
    ...runtime,
    ...Object.fromEntries(["Alert", "Box", "Chip", "MenuItem", "Stack", "TextField", "Typography"]
      .map((name) => [`@mui/material/${name}`, { default: name }])),
    "@/components/ui/Button": { Button: "button" },
    "@/styles/theme": { meridian: {} },
    "@/features/doctor/panelSx": { doctorPanelSx: {}, doctorButtonSx: {} },
    "@/features/ipd/api/ipd": { getWards: async () => [] },
    "@/features/ipd/wardEligibility": { sortWardsByEligibility: () => [] },
  }).ClinicalDispositionPanel);
  const offered = (context) => nodes(panel.render({ context, encounter: { id: "e" } }))
    .filter((node) => node.type === "button").map((node) => content(node).trim());
  const labels = (...names) => names.map((name) => translate(`ipd.disposition${name}`));
  assert.deepEqual(offered({ ward_round: true }).slice(0, -1), labels("Discharge", "Transfer"));
  assert.deepEqual(offered({}).slice(0, -1), labels("Admit", "Discharge", "Transfer", "FollowUp"));
});

test("the medicine chart strikes out the withdrawn dose, not the note that withdraws it", () => {
  const types = compile(source("components/tables/EMARTable/EMARTable.types.ts"), { "@/lib/i18n": { translate } });
  const Row = compile(source("components/tables/EMARTable/MedicationRow.tsx"), {
    "react/jsx-runtime": jsxRuntime,
    "./constants": compile(source("components/tables/EMARTable/constants.ts"), {}),
    "./EMARTable.types": types,
    "@/lib/api": { formatDateTime: String },
    "@/lib/i18n": { useLocale: () => ({ t: translate }) },
  }).default;
  const badge = (medication, corrected) => nodes(Row({ medication, corrected }))
    .find((node) => node.type === "span" && content(node) === types.MEDICATION_STATUS_LABELS[medication.status]);
  assert.match(badge({ status: "given" }, true).props.className, /line-through/);
  assert.doesNotMatch(badge({ status: "given" }, false).props.className, /line-through/);
  assert.doesNotMatch(badge({ status: "entered_in_error" }, false).props.className, /line-through/);
});
