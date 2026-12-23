import assert from "node:assert/strict";
import { test } from "node:test";

import { formatQuantity, formatQuantityDiff } from "../src/lib/format-quantity.ts";

test("formatQuantity strips redundant trailing decimals while preserving true fractions", () => {
  assert.equal(formatQuantity("36.00"), "36");
  assert.equal(formatQuantity("7.00"), "7");
  assert.equal(formatQuantity("130.00"), "130");
  assert.equal(formatQuantity("0.00"), "0");
  assert.equal(formatQuantity("7.50"), "7.5");
  assert.equal(formatQuantity("0.25"), "0.25");
  assert.equal(formatQuantity("-40.00"), "-40");
  assert.equal(formatQuantity("-40.50"), "-40.5");
  assert.equal(formatQuantity(100), "100");
  assert.equal(formatQuantity(null), "—");
  assert.equal(formatQuantity(""), "—");
});

test("formatQuantityDiff computes exact decimal differences without float noise", () => {
  assert.equal(formatQuantityDiff("100.00", "0"), "100");
  assert.equal(formatQuantityDiff("100.00", "25.50"), "74.5");
  assert.equal(formatQuantityDiff("10.10", "0.20"), "9.9");
  assert.equal(formatQuantityDiff("bad", "0"), "—");
});
