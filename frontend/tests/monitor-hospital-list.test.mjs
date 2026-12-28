import assert from "node:assert/strict";
import test from "node:test";

import { compile } from "./helpers/component-harness.mjs";

const { selectHospitals, problemCells } = compile(new URL("../src/features/monitor/hospitalList.ts", import.meta.url), {});

const row = (over) => ({
  facility_id: over.code, code: "", name: "", name_hi: null, district: "Mathura", block: null, status: "green",
  queue_waiting: 0, bed_occupancy_percent: 0, stock_below_reorder: 0, batches_expiring_30d: 0,
  staff_rostered_today: 3, equipment_down: 0, reason_items: [], ...over,
});
const rows = [
  row({ code: "CHC-B", name: "Baldeo CHC", name_hi: "बलदेव सीएचसी", status: "green", queue_waiting: 9, block: "Baldeo" }),
  row({ code: "DH-1", name: "District Hospital", status: "red", queue_waiting: 40, bed_occupancy_percent: 96 }),
  row({ code: "PHC-C", name: "Chhata PHC", status: "grey", queue_waiting: null, bed_occupancy_percent: null, stock_below_reorder: null }),
  row({ code: "CHC-A", name: "Aring CHC", status: "amber", stock_below_reorder: 12, block: "Goverdhan" }),
];
const pick = (over) =>
  selectHospitals(rows, { status: "all", query: "", block: "", sort: "problems", ...over }, (r) => r.name).map((r) => r.code);

test("hospitals with problems come first, then by name", () => {
  assert.deepEqual(pick({}), ["DH-1", "CHC-A", "PHC-C", "CHC-B"]);
  assert.deepEqual(pick({ sort: "name" }), ["CHC-A", "CHC-B", "PHC-C", "DH-1"]);
});

test("a hospital that sent no figure sorts last, below a true zero", () => {
  assert.deepEqual(pick({ sort: "waiting" }), ["DH-1", "CHC-B", "CHC-A", "PHC-C"]);
  assert.equal(pick({ sort: "beds" }).at(-1), "PHC-C");
  assert.equal(pick({ sort: "stock" })[0], "CHC-A");
});

test("status, block and search narrow the list together", () => {
  assert.deepEqual(pick({ status: "grey" }), ["PHC-C"]);
  assert.deepEqual(pick({ block: "Goverdhan" }), ["CHC-A"]);
  assert.deepEqual(pick({ query: "chc-" }), ["CHC-A", "CHC-B"]);
  assert.deepEqual(pick({ query: "बलदेव" }), ["CHC-B"]);
  assert.deepEqual(pick({ query: "chc-", status: "red" }), []);
});

test("only numbers the board's own rules call a problem are marked", () => {
  const thresholds = { bed_amber_percent: 85 };
  assert.deepEqual([...problemCells(row({ code: "ok", lab_pending: 500, queue_waiting: 60 }), thresholds)], []);
  assert.deepEqual(
    [...problemCells(row({
      code: "bad", bed_occupancy_percent: 85, stock_below_reorder: 1, batches_expiring_30d: 2, equipment_down: 1,
      reason_items: [{ code: "patients_waiting_idle_staff" }, { code: "no_staff_rostered" }],
    }), thresholds)].sort(),
    ["beds", "expiring", "machines", "staff", "stock", "waiting"],
  );
  assert.equal(problemCells(row({ code: "silent", bed_occupancy_percent: null, stock_below_reorder: null }), thresholds).size, 0);
});
