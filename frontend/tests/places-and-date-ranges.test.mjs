import assert from "node:assert/strict";
import test from "node:test";

import { compile } from "./helpers/component-harness.mjs";

const { districtName, stateName, officeName } = compile(new URL("../src/lib/places.ts", import.meta.url), {});
const { formatDate, formatDateRange } = compile(new URL("../src/lib/dates.ts", import.meta.url), {});

test("a district and state read in the chosen language", () => {
  assert.equal(districtName("Mathura", "hi"), "मथुरा");
  assert.equal(districtName("Mathura", "en"), "Mathura");
  assert.equal(stateName("UP", "en"), "UP");
  assert.equal(stateName("UP", "hi"), "उत्तर प्रदेश");
});

test("a place without a Hindi name keeps the name it has", () => {
  assert.equal(districtName("Somewhere New", "hi"), "Somewhere New");
  assert.equal(stateName("ZZ", "hi"), "ZZ");
  assert.equal(officeName("Dr. Asha Verma", "hi"), "Dr. Asha Verma");
});

test("a range names the year once unless it spans two", () => {
  assert.equal(formatDateRange("2026-09-28", "2026-12-26", "en"), "28 Sep – 26 Dec 2026");
  assert.equal(formatDateRange("2026-12-01", "2027-01-05", "en"), "1 Dec 2026 – 5 Jan 2027");
});

test("a timestamp gives the hospital's date, not the UTC one (found 30 Dec 2026)", () => {
  // Admitted at 00:15 on 30 December in India.
  assert.equal(formatDate("2026-12-29T18:45:00Z"), "30 Dec 2026");
  assert.equal(formatDate("2026-12-29T18:45:00.123456+00:00", "hi"), "30 दिस 2026");
  assert.equal(formatDate("2026-12-30"), "30 Dec 2026");
  // Typed in a form: no zone, so nothing to convert.
  assert.equal(formatDate("2026-12-29T23:45"), "29 Dec 2026");
  assert.equal(formatDateRange("2026-12-29T18:45:00Z", "2026-12-30T10:00:00Z"), "30 Dec 2026");
});
