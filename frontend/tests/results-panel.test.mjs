import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, flush } from "./helpers/component-harness.mjs";

const source = new URL("../src/features/doctor/hooks/useResults.ts", import.meta.url);
const row = (id) => ({ id, encounter_id: `E-${id}`, order_type: "lab", result_status: "verified", review_status: null, is_critical: false });
const result = (id) => ({ id: `R-${id}`, version: 1, is_current: true, status: "verified" });

function harness({ list } = {}) {
  const reads = [];
  let hook;
  const ui = componentHarness((deps) => {
    deps["@/components/ui/toast"] = { toast: { error() {}, success() {} } };
    deps["@/lib/api"] = { getUserFacingError: (error) => error.message };
    deps["../api"] = {
      listResultsWorklist: list ?? (async () => ({ items: [row("A"), row("B")], counts: { total: 2, unread: 2, critical: 0 } })),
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
  ui.reads[1].resolve({ items: [result("B")] }); await flush();
  assert.equal(ui.state().labResult.id, "R-B");
  ui.reads[0].resolve({ items: [result("A")] }); await flush();
  assert.equal(ui.state().selected.id, "B");
  assert.equal(ui.state().labResult.id, "R-B");
  assert.equal(ui.state().review.id, "V-B");
});

test("closing the panel drops the reply still on its way", async () => {
  const ui = harness(); ui.state(); ui.effects(); await flush();
  void ui.state().select(row("A"));
  ui.state().close();
  ui.reads[0].resolve({ items: [result("A")] }); await flush();
  assert.equal(ui.state().selected, null);
  assert.equal(ui.state().labResult, null);
});

test("the list is asked for page by page, a new tab or search starts at page one, and a late list is dropped", async () => {
  const asked = [];
  const ui = harness({ list: (request) => new Promise((resolve) => asked.push({ request, resolve })) });
  const answer = (index, ids, counts) => asked[index].resolve({ items: ids.map(row), counts });
  ui.state(); ui.effects();
  assert.deepEqual(asked[0].request, { view: "all", search: "", limit: 25, offset: 0 });
  answer(0, ["A"], { total: 260, unread: 40, critical: 1 }); await flush();
  assert.equal(ui.state().total, 260, "the pager counts every row, not only the 200 newest");

  ui.state().setPage(9); ui.state(); ui.effects();
  assert.equal(asked[1].request.offset, 225);
  ui.state().setFilter("unread"); ui.state(); ui.effects();
  assert.deepEqual(asked[2].request, { view: "unread", search: "", limit: 25, offset: 0 });
  answer(2, ["B"], { total: 260, unread: 40, critical: 1 }); await flush();
  answer(1, ["OLD"], { total: 260, unread: 40, critical: 1 }); await flush();
  assert.deepEqual(ui.state().items.map((item) => item.id), ["B"]);
  assert.equal(ui.state().total, 40);

  ui.state().setSearchText(" cbc "); ui.state(); ui.effects();
  await new Promise((resolve) => setTimeout(resolve, 350));
  ui.state(); ui.effects();
  assert.equal(asked[3].request.search, "cbc");
});

test("a typed value is marked high or low only against the plain range the lab typed", async () => {
  const { typedFlag, plainResultRows } = compile(new URL("../src/features/lab/result-rows.ts", import.meta.url), {});
  assert.equal(typedFlag("9.2", "12 - 16"), "abnormal_low");
  assert.equal(typedFlag("16", "12–16"), null);
  assert.equal(typedFlag("17", "12 to 16"), "abnormal_high");
  assert.equal(typedFlag("200", "< 200"), "abnormal_high");
  assert.equal(typedFlag("200", "≤ 200"), null);
  assert.equal(typedFlag("38", ">= 40"), "abnormal_low");
  for (const [value, range] of [["negative", "0 - 1"], ["5", null], ["5", "M 13-17, F 12-15"], ["1:80", "< 1:40"], ["5", "9 - 3"]]) {
    assert.equal(typedFlag(value, range), null, `${value} against ${range}`);
  }
  assert.equal(plainResultRows({ Hb: { value: 9.2, unit: "g/dL", reference_range: "12 - 16" } })[0].flag, "abnormal_low");
  assert.equal(plainResultRows({ Hb: 9.2 })[0].flag, null);
});

test("a result reads as words in a list, whichever way the lab stored it", () => {
  const { resultLine } = compile(new URL("../src/features/lab/result-rows.ts", import.meta.url), {});
  assert.equal(
    resultLine({
      HB: 6,
      PLT: 200,
      _analytes: { HB: { analyte_name: "Hemoglobin", unit: "g/dL", value: 6 }, PLT: { unit: "10^3/uL", value: 200 } },
    }),
    "Hemoglobin: 6 g/dL · PLT: 200 10^3/uL",
  );
  // The control room printed "[object Object]" for these.
  assert.equal(resultLine({ Iron: { value: 30, unit: "µg/dL", reference_range: "60 - 170" } }), "Iron: 30 µg/dL");
  assert.equal(resultLine({ Malaria: "Not seen" }), "Malaria: Not seen");
});
