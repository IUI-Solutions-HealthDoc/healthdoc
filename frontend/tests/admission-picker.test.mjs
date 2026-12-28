import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, nodes } from "./helpers/component-harness.mjs";

const { dayOfStay } = compile(new URL("../src/lib/dates.ts", import.meta.url), {});
const admission = (id, name, bed, ward) => ({
  id, patient_name: name, patient_identifier: `UH-${id}`, bed_number: bed, ward_id: ward, ward_name: `${ward} ward`,
  admitted_at: "2026-12-26T18:00:00Z", status: "admitted",
});
const admissions = [
  admission("1", "Usha Kashyap", "F-10", "Female"),
  admission("2", "Ram Lal", "M-1", "Male"),
  admission("3", "Asha Devi", "F-2", "Female"),
];

function setup(selectedId = "") {
  const chosen = [];
  const harness = componentHarness((react) => compile(
    new URL("../src/features/ipd/components/AdmissionPicker.tsx", import.meta.url), {
      ...react,
      "lucide-react": { Search: "icon" },
      "@/components/ui/Highlight": { Highlight: ({ text }) => text },
      "@/lib/dates": { dayOfStay: () => 3 },
    }).AdmissionPicker);
  const render = () => harness.render({ admissions, selectedId, onSelect: (id) => chosen.push(id) });
  return { render, chosen };
}
const rowsOf = (tree) => nodes(tree).filter((n) => n.type === "li").map((n) => content(n).replace(/\s+/g, " ").trim());

test("patients are grouped by ward, in bed-number order", () => {
  const { render } = setup();
  const rows = rowsOf(render());
  // F-2 before F-10: bed numbers are compared as numbers, not letter by letter.
  assert.deepEqual(rows.map((r) => r.split(" ")[0]), ["F-2", "F-10", "M-1"]);
});

test("a patient is found by name, identifier or bed", () => {
  const { render } = setup();
  for (const [query, expected] of [["usha", "F-10"], ["uh-2", "M-1"], ["f-2", "F-2"]]) {
    nodes(render()).find((n) => n.props?.id === "ipd-admission-search").props.onChange({ target: { value: query } });
    const rows = rowsOf(render());
    assert.equal(rows.length, 1, query);
    assert.ok(rows[0].startsWith(expected), `${query}: ${rows[0]}`);
  }
});

test("one ward can be shown, and a chosen patient can be changed", () => {
  const { render, chosen } = setup();
  const male = nodes(render()).find((n) => n.type === "button" && content(n).startsWith("Male ward"));
  male.props.onClick();
  const tree = render();
  assert.deepEqual(rowsOf(tree).map((r) => r.split(" ")[0]), ["M-1"]);
  nodes(tree).find((n) => n.type === "li").props.children.props.onClick();
  assert.deepEqual(chosen, ["2"]);

  const picked = setup("1");
  const card = picked.render();
  assert.match(content(card), /Usha Kashyap/);
  nodes(card).find((n) => n.type === "button").props.onClick();
  assert.deepEqual(picked.chosen, [""]);
});

test("the day of admission is day 1, by the facility's calendar", () => {
  const admitted = "2026-12-26T17:30:00Z"; // 23:00 in India
  assert.equal(dayOfStay(admitted, new Date("2026-12-26T17:45:00Z")), 1);
  assert.equal(dayOfStay(admitted, new Date("2026-12-26T18:45:00Z")), 2);
  assert.equal(dayOfStay("2026-12-31T06:00:00Z", new Date("2027-01-02T06:00:00Z")), 3);
});
