import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, flush } from "./helpers/component-harness.mjs";

const source = new URL("../src/features/doctor/hooks/useResults.ts", import.meta.url);
const row = (id) => ({ id, encounter_id: `E-${id}`, order_type: "lab", result_status: "verified", review_status: null, is_critical: false });
const result = (id) => ({ id: `R-${id}`, version: 1, is_current: true, status: "verified" });

function harness() {
  const reads = [];
  let hook;
  const ui = componentHarness((deps) => {
    deps["@/components/ui/toast"] = { toast: { error() {}, success() {} } };
    deps["../api"] = {
      listResultsWorklist: async () => [row("A"), row("B")],
      getLabResults: (id) => new Promise((resolve) => reads.push({ id, resolve })),
      getRadiologyReports: async () => [],
      getReviewsForItem: async (_encounter, id) => [{ id: `V-${id}`, status: "pending" }],
      createDoctorReview: async () => ({}), updateDoctorReview: async () => ({}),
    };
    const { useResults } = compile(source, deps);
    return function Probe() { hook = useResults(); return null; };
  });
  const state = () => { ui.render({}); return hook; };
  return { state, effects: () => ui.effects(), reads };
}

test("a slow reply for the previous patient never fills the panel of the one now open", async () => {
  const ui = harness(); ui.state(); ui.effects(); await flush();
  void ui.state().select(row("A"));
  void ui.state().select(row("B"));
  ui.reads[1].resolve([result("B")]); await flush();
  assert.equal(ui.state().labResult.id, "R-B");
  ui.reads[0].resolve([result("A")]); await flush();
  assert.equal(ui.state().selected.id, "B");
  assert.equal(ui.state().labResult.id, "R-B");
  assert.equal(ui.state().review.id, "V-B");
});

test("closing the panel drops the reply still on its way", async () => {
  const ui = harness(); ui.state(); ui.effects(); await flush();
  void ui.state().select(row("A"));
  ui.state().close();
  ui.reads[0].resolve([result("A")]); await flush();
  assert.equal(ui.state().selected, null);
  assert.equal(ui.state().labResult, null);
});
