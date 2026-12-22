import assert from "node:assert/strict";
import test from "node:test";
import { compile } from "./helpers/component-harness.mjs";

const { formatDurationMinutes, formatDurationHours } = compile(
  new URL("../src/lib/format-duration.ts", import.meta.url),
  {},
);

test("formatDurationMinutes renders compact human units in EN and HI", () => {
  assert.equal(formatDurationMinutes(45, "en"), "45 min");
  assert.equal(formatDurationMinutes(60, "en"), "1h");
  assert.equal(formatDurationMinutes(135, "en"), "2h 15m");
  assert.equal(formatDurationMinutes(4161, "en"), "2d 21h");
  assert.equal(formatDurationMinutes(2880, "en"), "2d");
  assert.equal(formatDurationMinutes(45, "hi"), "45 मिनट");
  assert.equal(formatDurationMinutes(4161, "hi"), "2 दिन 21 घंटे");
});

test("formatDurationHours renders days and hours cleanly for overdue badges", () => {
  assert.equal(formatDurationHours(18, "en"), "18h");
  assert.equal(formatDurationHours(48, "en"), "2d");
  assert.equal(formatDurationHours(104, "en"), "4d 8h");
  assert.equal(formatDurationHours(104, "hi"), "4 दिन 8 घंटे");
});
