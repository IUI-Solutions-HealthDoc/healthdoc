import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

const HOSPITAL = "f1";
const REFUSED = { code: "record_access_reason_required" };
const pageOf = (over = {}) => ({
  facility_id: HOSPITAL, facility_name: "District Hospital", facilities: [], doctors: [{ id: "d1", name: "Dr. Rao" }],
  summary: { visits: 60, patients: 58, opd: 60, ipd: 0, seen: 50, median_wait_minutes: 12, medicines: 0,
    medicines_dispensed: 0, lab_tests: 0, imaging: 0, outsourced: 0, results_pending: 0 },
  records: [{ visit_id: "v1", patient_name: "Sita Devi", visit_type: "opd", arrived_at: "2026-12-26T05:00:00Z", seen_at: null,
    doctors: [], diagnoses: [], medicines: [], lab_tests: [], imaging: [] }],
  total: 60, page: 1, page_size: 25, named: true, access_expires_at: new Date(Date.now() + 3_600_000).toISOString(), ...over,
});

function setup(answers) {
  const reads = [], opened = [], timers = [];
  globalThis.window = {
    setTimeout: (run, ms) => { timers.push({ run, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].run = () => {}; },
  };
  const board = { data: { facilities: [{ facility_id: HOSPITAL, name: "District Hospital" }] } };
  const facilityName = (_id, name) => name;
  const params = { get: () => null };
  const harness = componentHarness((react) => compile(
    new URL("../src/features/monitor/tabs/RecordsTab.tsx", import.meta.url), {
      ...react,
      "next/navigation": { useSearchParams: () => params },
      "@/components/tables/TablePager": { TablePager: "pager" },
      "@/lib/api": { formatDateTime: (v) => v },
      "@/lib/sex-label": { sexLabel: (_t, v) => v },
      "@/lib/useRetryKey": { useRetryKey: () => ({ keyFor: () => "key-1", saved() {} }) },
      "@/features/diagnostics/OutsourcedBadge": { OutsourcedBadge: "badge" },
      "@/features/lab/result-rows": { resultLine: () => "" },
      "@/lib/visit-type": { visitTypeShort: (type) => type },
      "../charts": { Loading: ({ error, loading }) => error ?? loading, Stat: "stat", StatGrid: "grid", whole: new Intl.NumberFormat("en-IN") },
      "../ControlRoomContext": { useControlRoom: () => ({ board, district: null, facilityId: null, setFacilityId() {}, refreshKey: 0, facilityName }) },
      "../formatters": { apiErrorCodeOf: (e) => e.code, formatDispenseStatus: (v) => v, formatMonitorError: (_e, fallback) => fallback },
      "../recordsApi": {
        RECORD_REASON_MIN: 20,
        getPatientRecords: async (query) => { reads.push(query); const a = answers.shift(); if (a.code) throw a; return a; },
        openRecordAccess: async (...args) => { opened.push(args); return {}; },
      },
    }).RecordsTab);
  const settle = async () => {
    let tree;
    for (let i = 0; i < 6; i++) { tree = harness.render({}); harness.effects(); await flush(); }
    return tree;
  };
  return { settle, reads, opened, timers };
}

test("named records ask for a reason, refuse a short one, then open", async () => {
  const { settle, reads, opened } = setup([REFUSED, pageOf()]);
  let tree = await settle();
  assert.equal(nodes(tree).filter((n) => n.type === "article").length, 0);
  const field = () => nodes(tree).find((n) => n.props?.id === "monitor-records-reason");
  const submit = () => nodes(tree).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });

  field().props.onChange({ target: { value: "just looking" } });
  tree = await settle();
  await submit();
  tree = await settle();
  assert.equal(opened.length, 0);
  assert.ok(nodes(tree).some((n) => n.props?.role === "alert"));

  field().props.onChange({ target: { value: "  Complaint about waiting time, CMO/112  " } });
  tree = await settle();
  await submit();
  tree = await settle();
  assert.deepEqual(opened, [[HOSPITAL, "Complaint about waiting time, CMO/112", "key-1"]]);
  assert.equal(reads.length, 2);
  assert.match(content(tree), /Sita Devi/);
});

test("the names leave the screen when the hour is over", async () => {
  const { settle, timers } = setup([pageOf()]);
  let tree = await settle();
  assert.match(content(tree), /Sita Devi/);
  timers.filter((timer) => timer.ms > 3_000_000).at(-1).run();
  tree = await settle();
  assert.doesNotMatch(content(tree), /Sita Devi/);
  assert.ok(nodes(tree).some((n) => n.props?.id === "monitor-records-reason"));
});

test("the pager covers the whole range, and another filter starts again from its first page", async () => {
  const { settle, reads } = setup([pageOf(), pageOf({ page: 2 }), pageOf({ total: 3 })]);
  let tree = await settle();
  const pager = () => nodes(tree).find((n) => n.type === "pager");
  assert.equal(pager().props.count, 60);
  pager().props.onPageChange(1);
  tree = await settle();
  assert.equal(reads.at(-1).page, 2);
  assert.equal(pager().props.page, 1);

  nodes(tree).find((n) => n.props?.id === "monitor-records-doctor").props.onChange({ target: { value: "d1" } });
  tree = await settle();
  assert.equal(reads.length, 3);
  assert.equal(reads.at(-1).page, 1);
  assert.equal(reads.at(-1).doctorId, "d1");
});
