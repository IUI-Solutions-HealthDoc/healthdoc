import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import { en } from "../src/lib/i18n/messages/en.ts";

// The hospital owner's decisions of 30 December 2026.

const source = (file) => new URL(`../src/${file}`, import.meta.url);
const { ageInDays, unusualVitals, USUAL_VITALS, vitalAgeGroup } = compile(source("lib/vital-ranges.ts"), {});

test("the usual range follows the patient's age, and an unknown age is not guessed", () => {
  const group = (days, years) => vitalAgeGroup({ days, years });
  assert.equal(group(0), "newborn");
  assert.equal(group(28), "newborn");
  assert.equal(group(29), "infant");
  assert.equal(group(365 * 2), "child1to2");
  assert.equal(group(null, 0), "infant");
  assert.equal(group(null, 4), "child3to5");
  assert.equal(group(null, 12), "child6to12");
  assert.equal(group(null, 17), "child13to17");
  assert.equal(group(null, 18), "adult");
  assert.equal(group(20, 40), "newborn", "a date of birth counts before the age in years");
  assert.equal(group(null, null), null);
  assert.deepEqual(unusualVitals({ pulse_bpm: 300 }, null), {});
  assert.equal(ageInDays(new Date(Date.now() - 86_400_000 * 3).toLocaleDateString("en-CA")), 3);
  assert.equal(ageInDays(null), null);
});

test("the same pulse is usual for a newborn and unusual for an adult", () => {
  assert.deepEqual(unusualVitals({ pulse_bpm: "150" }, "newborn"), {});
  assert.deepEqual(unusualVitals({ pulse_bpm: "150" }, "adult"), { pulse_bpm: "60–100" });
  assert.deepEqual(unusualVitals({ pulse_bpm: "", spo2_pct: undefined, temp_c: null }, "adult"), {});
  for (const ranges of Object.values(USUAL_VITALS)) {
    for (const [low, high] of Object.values(ranges)) assert.ok(low < high);
    assert.ok(ranges.bp_diastolic[1] < ranges.bp_systolic[1]);
  }
});

test("an unusual reading can be saved, an impossible one can't", async () => {
  const { addVitalsSchema } = compile(source("features/nurse/components/AddVitalsForm/validation.ts"), {
    zod: await import("zod"),
    "@/lib/i18n": { translate: (key, _locale, params) => `${key} ${params?.range ?? ""}` },
  });
  const base = { patient_id: "p", admission_id: "a", measured_at: "2026-01-01T10:00" };
  assert.ok(addVitalsSchema.safeParse({ ...base, pulse_bpm: 28, resp_rate: 70, bp_systolic: 45, bp_diastolic: 20, spo2_pct: 41 }).success);
  for (const reading of [{ pulse_bpm: 351 }, { temp_c: 46 }, { spo2_pct: 101 }, { resp_rate: 121 }, { pulse_bpm: 70.5 }]) {
    assert.equal(addVitalsSchema.safeParse({ ...base, ...reading }).success, false, JSON.stringify(reading));
  }
});

test("a critical alert can't be acknowledged without a note, and a picked note is enough", async () => {
  const sent = [];
  const alert = {
    id: "alert-1", test_name: "Potassium", patient_name: "Synthetic", is_acknowledged: false, status: "unacknowledged",
    created_at: "2026-12-30T01:00:00Z", critical_reasons: [], result_data: {},
  };
  const ui = componentHarness((runtime) => compile(source("features/lab/components/CriticalAlertsModal.tsx"), {
    ...runtime,
    "lucide-react": { AlertTriangle: "icon", CheckCircle: "icon", Clock: "icon", X: "icon" },
    "@/lib/api": { formatDateTime: String },
    "@/features/lab/api": {
      listCriticalAlerts: async () => ({ items: [alert], total: 1 }),
      acknowledgeCriticalAlert: async (...args) => { sent.push(args); return alert; },
    },
  }).CriticalAlertsModal);
  const props = { isOpen: true, open: true, onClose() {} };
  ui.render(props); ui.effects(); await flush();
  let tree = ui.render(props);
  const save = () => nodes(tree).find((n) => n.type === "button" && content(n).includes(en["lab.critical.acknowledge"]));
  assert.equal(save().props.disabled, true);
  const note = () => nodes(tree).find((n) => n.type === "input" && n.props.maxLength === 500);
  note().props.onChange({ target: { value: "  ok      " } }); tree = ui.render(props);
  assert.equal(save().props.disabled, true, "spaces are not a note");
  const quick = nodes(tree).find((n) => n.type === "select");
  const choice = nodes(quick).filter((n) => n.type === "option" && n.props.value)[1].props.value;
  quick.props.onChange({ target: { value: choice } }); tree = ui.render(props);
  assert.equal(note().props.value, choice, "a picked note can still be changed");
  assert.equal(save().props.disabled, false);
  save().props.onClick(); await flush();
  assert.deepEqual(sent[0].slice(0, 2), ["alert-1", choice]);
});

test("every quick note passes the server's minimum of ten characters", () => {
  for (const [key, text] of Object.entries(en)) {
    if (key.startsWith("lab.critical.quick.")) assert.ok(text.length >= 10, key);
  }
});

test("no screen falls back to a counter that the hospital didn't list", () => {
  const hook = readFileSync(source("features/receptionist/useDeskCounter.ts"), "utf8");
  assert.doesNotMatch(hook, /"Counter 1"\s*[;,\]]/);
  assert.match(hook, /counters\.includes\(stored\)/);
});
