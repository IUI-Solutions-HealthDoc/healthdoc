import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function load(file) {
  const compiled = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", compiled)(() => ({}), exports);
  return exports;
}

const { groupTariffs, tariffState } = load("../src/features/billing/lib/tariff-groups.ts");
const { kpiGoodDirection } = load("../src/lib/kpi.ts");
const TODAY = "2026-12-29";
const row = (id, values) => ({
  id, charge_code: "CONSULT-OPD", scheme_code: null, is_active: true, effective_from: "2026-01-01", effective_to: null, ...values,
});

test("a revised tariff is one entry: today's price shown, older versions folded away", () => {
  const groups = groupTariffs([
    row("old", { effective_to: "2026-12-15" }),
    row("now", { effective_from: "2026-12-16" }),
    row("next", { effective_from: "2027-01-01" }),
    row("retired", { effective_from: "2026-12-10", is_active: false }),
    row("scheme", { scheme_code: "PMJAY" }),
  ], TODAY);
  assert.equal(groups.length, 2, "one for the code, one for its scheme price");
  assert.deepEqual(groups[0].shown.map((r) => r.id), ["next", "now"]);
  assert.deepEqual(groups[0].past.map((r) => r.id), ["retired", "old"]);
  assert.deepEqual(groups[1].shown.map((r) => r.id), ["scheme"]);
});

test("a code with nothing in force still shows its latest version", () => {
  const [group] = groupTariffs([
    row("a", { effective_from: "2026-01-01", effective_to: "2026-03-01" }),
    row("b", { effective_from: "2026-03-02", effective_to: "2026-06-01" }),
  ], TODAY);
  assert.deepEqual([group.shown.map((r) => r.id), group.past.map((r) => r.id)], [["b"], ["a"]]);
});

test("the last day of a price is still in use, and a retired one never is", () => {
  assert.equal(tariffState(row("x", { effective_to: TODAY }), TODAY), "current");
  assert.equal(tariffState(row("x", { effective_to: "2026-12-28" }), TODAY), "ended");
  assert.equal(tariffState(row("x", { effective_from: "2026-12-30" }), TODAY), "upcoming");
  assert.equal(tariffState(row("x", { is_active: false }), TODAY), "retired");
});

test("a longer wait is not shown as good news", () => {
  assert.equal(kpiGoodDirection("OPD_AVG_WAIT_MINS"), "down");
});
