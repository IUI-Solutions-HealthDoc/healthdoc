import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import * as errorPolicy from "../src/lib/api-error-policy.mjs";

/** Finding a patient and correcting their details at the desk; synthetic people and transport. */

class ApiError extends Error {
  constructor(code, message, payload) { super(message); this.code = code; this.payload = payload; }
}
const at = (path) => new URL(`../src/${path}`, import.meta.url);
const Modal = ({ title, children, actions }) => ({ type: "dialog", props: { title, children: [children, actions] } });
const dates = compile(at("lib/dates.ts"), {});
const RECORD = {
  id: "p1", uhid: "UH-1", thid: null, full_name: "Asha Kumari", sex: "female", dob: "1990-02-14", age_years: 36,
  mobile: "+919876543210", guardian_name: null, guardian_relationship: null, address_line: null, village_town: null,
  district: "Ajmer", state_code: "RJ", pincode: null, photo_file_id: null, row_version: 3,
};

function screen(name, props, api) {
  let keys = 0;
  const calls = [];
  const wrapped = Object.fromEntries(Object.entries(api).map(([fn, run]) => [fn, async (...args) => {
    calls.push({ fn, args });
    return run(...args);
  }]));
  const ui = componentHarness((runtime) => {
    const shared = {
      ...runtime,
      react: { ...runtime.react, useMemo: (compute) => compute(), useId: () => "f", useSyncExternalStore: (_s, read) => read() },
      "lucide-react": { Check: "svg", Printer: "svg", ChevronDown: "svg" },
      "@/components/ui/Modal": { Modal },
      "@/components/ui": { PatientAvatar: () => null },
      "@/components/ui/PatientAvatar": { PatientAvatar: () => null },
      "@/components/ui/toast": { toast: { success() {}, error() {} } },
      "@/lib/api": { ApiError, newIdempotencyKey: () => `key-${++keys}` },
      "@/lib/api-error-policy.mjs": errorPolicy,
      "@/lib/dates": dates,
      "@/lib/sex-label": compile(at("lib/sex-label.ts"), {}),
      "./api": wrapped,
      "./types": compile(at("features/receptionist/types.ts"), {}),
      "./patientValidation": compile(at("features/receptionist/patientValidation.ts"), {}),
      "./PatientCardModal": { PatientCardModal: () => null },
    };
    shared["@/lib/useRetryKey"] = compile(at("lib/useRetryKey.ts"), {
      ...shared, react: { ...shared.react, useMemo: (compute) => shared.react.useRef(compute()).current },
    });
    shared["./BirthField"] = compile(at("features/receptionist/BirthField.tsx"), shared);
    shared["./ageText"] = compile(at("features/receptionist/ageText.ts"), shared);
    shared["./relationships"] = compile(at("features/receptionist/relationships.ts"), shared);
    return compile(at(`features/receptionist/${name}.tsx`), shared)[name];
  });
  const render = () => ui.render(props);
  const all = () => nodes(render());
  const field = (key) => all().find((node) => node.props?.name === key)?.props;
  return {
    all, field,
    text: () => content(render()).replace(/\s+/g, " "),
    sent: (fn) => calls.filter((call) => call.fn === fn).map((call) => call.args),
    type: (key, value) => field(key).onChange({ target: { value } }),
    button: (label) => all().find((node) => node.type === "button" && content(node).trim().startsWith(label))?.props,
    async settle() { render(); ui.effects(); await flush(); render(); },
    async submit() {
      const form = all().find((node) => node.type === "form");
      form.props.onSubmit({ preventDefault() {} });
      await flush();
      await flush();
    },
  };
}

function editing(updatePatientDemographics) {
  const saved = [];
  const view = screen("EditPatientModal", { patientId: "p1", onClose() {}, onSaved: (patient) => saved.push(patient) }, {
    getPatientRecord: async () => RECORD,
    updatePatientDemographics,
    uploadPatientPhoto: async () => ({}),
    deletePatientPhoto: async () => ({}),
  });
  return { ...view, saved };
}

test("a correction sends only what the desk changed, with the version it read", async () => {
  const view = editing(async (_id, payload) => ({ ...RECORD, ...payload, row_version: 4 }));
  await view.settle();
  await view.submit();
  assert.equal(view.sent("updatePatientDemographics").length, 0, "nothing changed, nothing sent");

  view.type("full_name", "Asha Kumari Verma");
  view.type("mobile", "98765 43211");
  await view.submit();
  const [id, payload, version, key] = view.sent("updatePatientDemographics")[0];
  assert.deepEqual([id, payload, version], ["p1", { full_name: "Asha Kumari Verma", mobile: "+919876543211" }, 3]);
  assert.match(key, /^key-/);
  assert.equal(view.saved[0].row_version, 4);
});

test("someone else's save is loaded underneath and the desk's own change stays", async () => {
  const theirs = { ...RECORD, district: "Jaipur", row_version: 4 };
  let first = true;
  const view = editing(async (_id, payload) => {
    if (first) { first = false; throw new ApiError(409, "Changed", { code: "stale_write", current: theirs }); }
    return { ...theirs, ...payload, row_version: 5 };
  });
  await view.settle();
  view.type("full_name", "Asha Verma");
  await view.submit();
  assert.equal(view.field("full_name").value, "Asha Verma");
  assert.equal(view.field("district").value, "Jaipur");
  assert.equal(view.saved.length, 0);
  await view.submit();
  const [before, after] = view.sent("updatePatientDemographics");
  assert.equal(after[2], 4);
  assert.deepEqual(after[1], { full_name: "Asha Verma" });
  assert.notEqual(after[3], before[3], "another version is another write");
});

test("a child needs a guardian before the date of birth is saved", async () => {
  const view = editing(async () => { throw new Error("must not be sent"); });
  await view.settle();
  view.type("dob", `${new Date().getFullYear() - 5}-01-01`);
  await view.submit();
  assert.equal(view.sent("updatePatientDemographics").length, 0);
  assert.match(view.text(), /under 18/i);
});

function searching(searchPatients = async () => ({ items: [], total: 0 })) {
  return screen("PatientSearch", { onSelect() {} }, { searchPatients });
}

test("a scanned card is cleaned, and each tab searches only its own boxes", async () => {
  const view = searching();
  view.type("uhid", "*in-rj-jpr001-2026-000001-7\r\n");
  await view.submit();
  assert.deepEqual(view.sent("searchPatients")[0][0], { uhid: "IN-RJ-JPR001-2026-000001-7" });

  view.button("By name").onClick();
  view.type("full_name", "Asha Kumari");
  view.type("age_mode", "age");
  view.type("age_years", "36");
  await view.submit();
  assert.deepEqual(view.sent("searchPatients")[1][0], { full_name: "Asha Kumari", age_years: "36" });
});

test("a wrong number says what is wrong with it once Search is pressed, and is not sent", async () => {
  const view = searching();
  view.type("mobile", "12345");
  assert.equal(view.field("mobile")["aria-invalid"], false, "a half-typed number is not a mistake yet");
  await view.submit();
  assert.equal(view.field("mobile")["aria-invalid"], true);
  assert.equal(view.sent("searchPatients").length, 0);
});

test("a name alone asks for the date of birth or age", async () => {
  const view = searching();
  view.button("By name").onClick();
  view.type("full_name", "Asha Kumari");
  await view.submit();
  assert.equal(view.sent("searchPatients").length, 0);
  assert.equal(view.field("dob")["aria-invalid"], true);
});
