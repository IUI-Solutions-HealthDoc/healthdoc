import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

/** The booking and rescheduling dialogs, with synthetic people and transport. */

const at = (path) => new URL(`../src/${path}`, import.meta.url);
const Modal = ({ title, children, actions }) => ({ type: "dialog", props: { title, children: [children, actions] } });
const dates = compile(at("lib/dates.ts"), {});
const TODAY = dates.localToday();
const TOMORROW = dates.localToday(new Date(Date.now() + 24 * 3600 * 1000));
const PATIENT = { id: "p1", uhid: "UH-1", thid: null, full_name: "Asha Kumari", sex: "female", mobile_masked: "******3210" };
const DEPARTMENTS = [{ id: "d1", name: "Cardiology", name_hi: null }, { id: "d2", name: "Medicine", name_hi: null }];
const SERVICES = [
  { id: "s1", name: "Heart check", name_hi: null, department_id: "d1", duration_minutes: 30, is_active: true },
  { id: "s2", name: "Follow-up", name_hi: null, department_id: null, duration_minutes: 10, is_active: true },
];

function dialog(name, props, stubs = {}) {
  const calls = [];
  const focused = [];
  globalThis.document = { getElementById: (id) => ({ focus: () => focused.push(id) }) };
  let keys = 0;
  const impl = {
    listBookableProviders: async () => ({ items: [{ staff_user_id: "doc1", staff_name: "Dr Rao", department_id: "d1" }] }),
    createAppointment: async (payload) => ({ id: "a1", ...payload }),
    updateAppointment: async (id, payload) => ({ ...props.appointment, ...payload }),
    ...stubs,
  };
  const api = Object.fromEntries(Object.entries(impl).map(([fn, run]) => [fn, async (...args) => {
    calls.push({ fn, args });
    return run(...args);
  }]));
  const ui = componentHarness((runtime) => {
    const lib = { newIdempotencyKey: () => `key-${++keys}`, getUserFacingError: (error, fallback) => error.message || fallback };
    const shared = {
      ...runtime,
      react: { ...runtime.react, useMemo: (compute) => compute(), useId: () => "f" },
      "@/components/ui/Modal": { Modal },
      "@/lib/api": lib,
      "@/lib/dates": dates,
      "@/features/receptionist/api": { searchPatients: stubs.searchPatients ?? (async () => ({ items: [PATIENT] })) },
      "@/features/receptionist/patientValidation": compile(at("features/receptionist/patientValidation.ts"), {}),
      "../api": api,
      "./api": api,
    };
    const load = (file) => compile(at(`features/appointments/${file}`), shared);
    shared["../deskLogic"] = shared["./deskLogic"] = load("deskLogic.ts");
    shared["../useBookableProviders"] = load("useBookableProviders.ts");
    shared["../useGuardedWrites"] = load("useGuardedWrites.ts");
    shared["./dialogStyles"] = load("components/dialogStyles.ts");
    shared["./ProviderSelect"] = load("components/ProviderSelect.tsx");
    shared["./AppointmentPatientPicker"] = load("components/AppointmentPatientPicker.tsx");
    return load(`components/${name}.tsx`)[name];
  });
  const render = () => ui.render(props);
  const field = (key) => nodes(render()).find((node) => node.props?.name === key)?.props;
  return {
    calls, focused, render, field,
    text: () => content(render()).replace(/\s+/g, " "),
    sent: (fn) => calls.filter((call) => call.fn === fn).map((call) => call.args),
    type: (key, value) => field(key).onChange({ target: { value } }),
    tick: (key, checked) => field(key).onChange({ target: { checked } }),
    button: (label) => nodes(render()).find((node) => node.type === "button" && content(node).includes(label))?.props,
    async settle() { render(); ui.effects(); await flush(); await flush(); render(); ui.effects(); },
    async submit() {
      await nodes(render()).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
      await flush();
    },
  };
}

function booking(stubs) {
  const booked = [];
  const view = dialog("BookAppointmentModal", {
    initialDate: TOMORROW, departments: DEPARTMENTS, services: SERVICES, serviceLabel: (service) => service.name,
    onClose() {}, onBooked: (appointment) => booked.push(appointment),
  }, stubs);
  return { ...view, booked };
}
async function withPatient(view) {
  view.type("patient_query", "9876543210");
  view.button("Search").onClick({ preventDefault() {} });
  await flush();
  view.button("Asha Kumari").onClick();
}

test("nobody is reported off duty before a department is chosen", async () => {
  const view = booking({ listBookableProviders: async () => ({ items: [] }) });
  await view.settle();
  assert.equal(view.sent("listBookableProviders").length, 0);
  assert.doesNotMatch(view.text(), /No provider is rostered/);
  assert.equal(view.field("doctor_user_id").disabled, true);
  view.type("department_id", "d1");
  await view.settle();
  assert.deepEqual(view.sent("listBookableProviders"), [[TOMORROW, "d1"]]);
  assert.match(view.text(), /No provider is rostered/);
});

test("a roster that did not load offers Retry instead of saying nobody is on duty", async () => {
  let fail = true;
  const view = booking({ listBookableProviders: async () => { if (fail) throw new Error("x"); return { items: [] }; } });
  view.type("department_id", "d1");
  await view.settle();
  assert.doesNotMatch(view.text(), /No provider is rostered/);
  fail = false;
  view.button("Retry").onClick();
  await view.settle();
  assert.match(view.text(), /No provider is rostered/);
});

test("an empty booking marks its fields, goes to the first one and sends nothing", async () => {
  const view = booking();
  await view.submit();
  assert.match(view.text(), /select a patient/i);
  assert.equal(view.field("department_id")["aria-invalid"], true);
  assert.deepEqual(view.focused, ["f-patient"]);
  assert.equal(view.sent("createAppointment").length, 0);
});

test("saving after a search without a match still asks for the patient", async () => {
  const view = booking({ searchPatients: async () => ({ items: [] }) });
  view.type("patient_query", "9876543210");
  view.button("Search").onClick({ preventDefault() {} });
  await flush();
  assert.match(view.text(), /No patient matches/);
  await view.submit();
  assert.match(view.text(), /No patient matches.*select a patient/i);
  assert.equal(view.sent("createAppointment").length, 0);
});

test("a walk-in is not a teleconsultation: ticking one clears the other", () => {
  const view = booking();
  view.tick("is_walk_in", true);
  view.tick("is_teleconsult", true);
  assert.deepEqual([view.field("is_walk_in").checked, view.field("is_teleconsult").checked], [false, true]);
  view.tick("is_walk_in", true);
  assert.deepEqual([view.field("is_walk_in").checked, view.field("is_teleconsult").checked], [true, false]);
});

test("a service brings its department and length, and a lost reply is retried under the same key", async () => {
  let lost = true;
  const view = booking({ createAppointment: async (payload) => { if (lost) { lost = false; throw new Error("Connection lost"); } return { id: "a1", ...payload }; } });
  await withPatient(view);
  view.type("service_id", "s1");
  await view.settle();
  assert.equal(view.field("department_id").value, "d1");
  assert.deepEqual([view.field("duration_minutes").value, view.field("duration_minutes").disabled], ["30", true]);
  view.type("doctor_user_id", "doc1");
  await view.submit();
  assert.match(view.text(), /Connection lost/);
  await view.submit();
  const [first, second] = view.sent("createAppointment");
  assert.deepEqual(second, first);
  assert.deepEqual(
    [first[0].patient_id, first[0].department_id, first[0].doctor_user_id, first[0].start_time, first[0].duration_minutes],
    ["p1", "d1", "doc1", "09:00", 30],
  );
  assert.equal(view.booked.length, 1);
});

test("another department drops a service and a doctor that belong to the first", async () => {
  const view = booking({ listBookableProviders: async (_date, department) => ({ items: department === "d1" ? [{ staff_user_id: "doc1", staff_name: "Dr Rao" }] : [] }) });
  view.type("service_id", "s1");
  await view.settle();
  view.type("doctor_user_id", "doc1");
  view.type("department_id", "d2");
  await view.settle();
  await view.settle();
  assert.deepEqual([view.field("service_id").value, view.field("doctor_user_id").value], ["", ""]);
});

test("the time follows the date until the desk types one", () => {
  const view = booking();
  assert.equal(view.field("start_time").value, "09:00");
  const { defaultStartTime } = compile(at("features/appointments/deskLogic.ts"), {
    "@/lib/api": {}, "@/lib/dates": dates, "@/features/receptionist/patientValidation": {},
  });
  const now = [defaultStartTime(TODAY)];
  view.type("appointment_date", TODAY);
  now.push(defaultStartTime(TODAY)); // a quarter-hour may turn while this runs
  assert.ok(now.includes(view.field("start_time").value));
  assert.equal(view.field("start_time")["aria-invalid"], undefined);
  view.type("start_time", "17:45");
  view.type("appointment_date", TOMORROW);
  assert.equal(view.field("start_time").value, "17:45");
});

test("moving an appointment keeps a doctor who is off that day unless the desk changes them", async () => {
  const appointment = {
    id: "a1", department_id: "d1", appointment_date: TOMORROW, start_time: "10:00",
    doctor_user_id: "doc7", doctor_name: "Dr Sen", patient_name: "Asha Kumari",
  };
  const moved = [];
  const view = dialog("RescheduleAppointmentModal", { appointment, onClose() {}, onMoved: (next) => moved.push(next) });
  await view.settle();
  assert.match(view.text(), /Dr Sen/);
  view.type("start_time", "11:15");
  await view.submit();
  assert.deepEqual(view.sent("updateAppointment")[0].slice(0, 2), ["a1", { appointment_date: TOMORROW, start_time: "11:15" }]);
  assert.equal(moved.length, 1);
});
