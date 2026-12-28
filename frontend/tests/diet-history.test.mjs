import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

const dates = compile(new URL("../src/lib/dates.ts", import.meta.url), {});
const meal = (id, over) => ({
  id, meal: "lunch", status: "served", notes: null, service_date: "2026-12-25", recorded_at: "2026-12-25T08:00:00Z",
  recorded_by_name: "Nurse Rekha", corrected_from: null, corrected_at: null, corrected_by_name: null, correction_reason: null, ...over,
});
const meals = [
  meal("a", {}),
  meal("b", { meal: "dinner", status: "refused", corrected_from: "served", corrected_at: "2026-12-25T09:00:00Z",
    corrected_by_name: "Asha", correction_reason: "Tray came back" }),
  meal("c", { meal: "breakfast", status: "not_served", notes: "Away for scan", service_date: "2026-12-24" }),
];

function setup({ fail = false } = {}) {
  const row = {
    admission_id: "a1", ward_name: "Female ward", bed_number: "F-2", patient_name: "Usha Kashyap", uhid: "UH-1",
    admitted_at: "2026-12-20T06:00:00Z", diet: null, meals: [], stay: { refused: 1, not_served: 1, corrected: 1 },
  };
  const harness = componentHarness((react) => compile(
    new URL("../src/features/kitchen/DietHistoryPanel.tsx", import.meta.url), {
      ...react,
      "@/components/ui/Drawer": { Drawer: "drawer" },
      "@/lib/api": { formatDateTime: (v) => v },
      "@/lib/dates": dates,
      "./api": {
        getDietHistory: async () => { if (fail) throw new Error("down"); return []; },
        getMealHistory: async () => meals,
      },
    }).DietHistoryPanel);
  const settle = async () => {
    let tree;
    for (let i = 0; i < 4; i++) { tree = harness.render({ row, onClose() {} }); harness.effects(); await flush(); }
    return tree;
  };
  return { settle };
}

test("meals open on the problems, and every meal is one click away", async () => {
  const { settle } = setup();
  let tree = await settle();
  nodes(tree).filter((n) => n.props?.role === "tab")[1].props.onClick();
  tree = await settle();
  assert.equal(nodes(tree).filter((n) => n.type === "li").length, 2);
  assert.match(content(tree), /Corrected from "Served" by Asha/);
  assert.match(content(tree), /Away for scan/);

  nodes(tree).find((n) => n.type === "button" && content(n).startsWith("Show all meals")).props.onClick();
  tree = await settle();
  assert.equal(nodes(tree).filter((n) => n.type === "li").length, 3);
});

test("a history that cannot be read says so instead of looking empty", async () => {
  const tree = await setup({ fail: true }).settle();
  assert.ok(nodes(tree).some((n) => n.props?.role === "alert"));
  assert.doesNotMatch(content(tree), /No diet has been ordered/);
});
