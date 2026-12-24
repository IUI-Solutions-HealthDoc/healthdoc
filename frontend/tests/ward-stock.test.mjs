import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

const url = (name) => new URL(`../src/features/laundry/${name}`, import.meta.url);
const wards = [{ id: "ward-a", name: "Ward A" }, { id: "ward-b", name: "Ward B" }];
const line = (over = {}) => ({
  item_type: "bed_sheet", par_quantity: 40, set_at: "2026-12-20T05:00:00Z", at_laundry: 10, lost: 3, in_ward: 27, ...over,
});

async function screen({ items = [line()], canEdit = true, fail = () => false, wardsState = "ready" } = {}) {
  class ApiError extends Error {}
  const writes = [];
  let keys = 0;
  const lib = {
    ApiError,
    formatDateTime: (value) => value.slice(0, 10),
    newIdempotencyKey: () => `key-${++keys}`,
    api: async (path, options) => {
      if (options?.method !== "POST") return { ward_id: "ward-a", ward_name: "Ward A", items };
      writes.push({ path, key: options.idempotencyKey, ...JSON.parse(options.body) });
      if (fail()) throw new ApiError("No connection");
      return { ward_id: "ward-a", ward_name: "Ward A", items: [line({ lost: 0, in_ward: 30 })] };
    },
  };
  const ui = componentHarness((runtime) => compile(url("WardStockView.tsx"), {
    ...runtime, "@/lib/api": lib, "./api": compile(url("api.ts"), { "@/lib/api": lib }),
  }).WardStockView);
  const render = () => ui.render({ wards: wardsState === "ready" ? wards : [], wardsState, version: 0, canEdit });
  render(); ui.effects(); await flush();
  const find = (type) => nodes(render()).filter((node) => node.type === type);
  return {
    writes,
    text: () => content(render()),
    inputs: () => find("input"),
    type: (index, value) => find("input")[index].props.onChange({ target: { value } }),
    press: async (label) => { find("button").find((b) => content(b) === label).props.onClick(); await flush(); },
  };
}

test("only a changed level is saved, and an unchanged one is never sent as a replacement", async () => {
  const ui = await screen();
  ui.type(0, "40");
  await ui.press("Save levels");
  assert.equal(ui.writes.length, 0);
  assert.match(ui.text(), /No level was changed/);
  ui.type(1, "12");
  await ui.press("Save levels");
  assert.deepEqual(ui.writes, [
    { path: "/laundry/wards/ward-a/stock", key: "key-1", levels: [{ item_type: "draw_sheet", par_quantity: 12 }] },
  ]);
});

test("mark replaced sends the same level again and clears the loss", async () => {
  const ui = await screen();
  assert.match(ui.text(), /since 2026-12-20/);
  await ui.press("Mark replaced");
  assert.deepEqual(ui.writes[0].levels, [{ item_type: "bed_sheet", par_quantity: 40 }]);
  assert.doesNotMatch(ui.text(), /Mark replaced/);
});

test("a save repeated after a lost connection keeps its key", async () => {
  let down = true;
  const ui = await screen({ fail: () => down });
  ui.type(0, "50");
  await ui.press("Save levels");
  assert.match(ui.text(), /No connection/);
  down = false;
  await ui.press("Save levels");
  assert.deepEqual(ui.writes.map((write) => write.key), ["key-1", "key-1"]);
});

test("a level that is not a whole number is refused on the screen", async () => {
  for (const wrong of ["1.5", "-1", "5001", "ten"]) {
    const ui = await screen();
    ui.type(0, wrong);
    await ui.press("Save levels");
    assert.equal(ui.writes.length, 0, wrong);
    assert.match(ui.text(), /Bed sheet: enter a whole number from 0 to 5000/);
  }
});

test("a nurse sees the numbers without any way to change them", async () => {
  const ui = await screen({ canEdit: false });
  assert.equal(ui.inputs().length, 0);
  assert.doesNotMatch(ui.text(), /Save levels|Mark replaced/);
  assert.match(ui.text(), /Bed sheet\s+40\s+10\s+3/);
});

test("wards that could not be loaded are not shown as no wards", async () => {
  assert.match((await screen({ wardsState: "failed" })).text(), /Could not load the list of wards/);
});
