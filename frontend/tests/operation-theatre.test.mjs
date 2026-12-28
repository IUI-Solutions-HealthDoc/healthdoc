import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

const dates = compile(new URL("../src/lib/dates.ts", import.meta.url), {});
const age = compile(new URL("../src/lib/format-age.ts", import.meta.url), { "@/lib/i18n": { translate: (k) => k } });
const api = (rows) => ({
  api: async () => rows,
  formatDateTime: (iso) => iso,
  getUserFacingError: (err, fallback) => err.message || fallback,
});
const visit = (id, over) => ({
  visit_id: id, visit_number: `VST-${id}`, visit_type: "opd", visit_date: "2026-12-23T05:00:00Z", patient_id: "p1",
  patient_name: "Usha Kashyap", patient_identifier: "UH-1", patient_age: 41, patient_sex: "female", admission_id: null, ...over,
});

const search = (react, rows) => compile(
  new URL("../src/features/ot/components/TheatrePatientSearch.tsx", import.meta.url), {
    ...react, "lucide-react": { Search: "svg" }, "@/components/ui/Highlight": { Highlight: ({ text }) => text }, "@/lib/api": api(rows),
    "@/lib/dates": dates, "@/lib/format-age": age,
  });

test("the visit a patient is admitted on is the current one, however old; otherwise the latest is", () => {
  let current;
  componentHarness((react) => { current = search(react, []).currentVisitIds; return () => null; });
  assert.deepEqual([...current([
    visit("new", { visit_date: "2026-12-24T05:00:00Z" }),
    visit("ward", { visit_date: "2026-12-20T05:00:00Z", admission_id: "a1" }),
    visit("late", { patient_id: "p2", visit_date: "2026-12-24T05:00:00Z" }),
    visit("early", { patient_id: "p2", visit_date: "2026-12-21T05:00:00Z" }),
  ])].sort(), ["late", "ward"]);
});

test("each result is a button that names the visit by its date", async () => {
  const chosen = [];
  const rows = [visit("b"), visit("a", { visit_date: "2026-12-20T05:00:00Z" })];
  const harness = componentHarness((react) => search(react, rows).TheatrePatientSearch);
  const props = { selected: null, onSelect: (v) => chosen.push(v), missing: false };
  let tree = harness.render(props);
  nodes(tree).find((n) => n.type === "input").props.onChange({ target: { value: "usha" } });
  tree = harness.render(props);
  nodes(tree).find((n) => n.type === "button").props.onClick();
  await flush();
  tree = harness.render(props);
  const items = nodes(tree).filter((n) => n.type === "li");
  assert.equal(items.length, 2);
  assert.match(content(items[0]), /Current visit/);
  assert.match(content(items[1]), /Older visit/);
  nodes(items[1]).find((n) => n.type === "button").props.onClick();
  assert.equal(chosen[0].visit_id, "a");
});

function record(detail) {
  const harness = componentHarness((react) => compile(
    new URL("../src/features/ot/components/OperativeRecordDrawer.tsx", import.meta.url), {
      ...react, "@/components/ui/Drawer": { Drawer: "drawer" }, "@/lib/api": api([]), "@/lib/format-age": age,
      "../api": { getOtSchedule: async () => { if (!detail) throw new Error("No connection"); return detail; } },
    }).OperativeRecordDrawer);
  return async () => {
    let tree;
    for (let i = 0; i < 3; i++) {
      tree = harness.render({ schedule: { id: "s1", patient_name: "Usha", theatre_number: "OT-1" }, onClose() {} });
      harness.effects(); await flush();
    }
    return tree;
  };
}

test("a completed case shows who operated and does not claim a count nobody confirmed", async () => {
  const tree = await record({
    pre_op_checklist: { verified_at: "2026-12-25T06:00:00Z" },
    record: { procedure_performed: "Appendectomy", surgeon_name: "Dr Asha", sponge_needle_count_correct: null,
      recovery_status: "stable_in_pacu", created_at: "2026-12-25T07:00:00Z", recorded_by_name: "Dr Asha" },
  })();
  const text = content(tree);
  assert.match(text, /Dr Asha/);
  assert.match(text, /Not confirmed/);
  assert.match(text, /Stable in PACU/);
});

test("a record that cannot be read says so and offers another try", async () => {
  const tree = await record(null)();
  assert.match(content(nodes(tree).find((n) => n.props?.role === "alert")), /No connection.*Try again|No connection.*Retry/);
});
