import test from "node:test";
import assert from "node:assert/strict";

import { dismiss, getSnapshot, toast } from "../src/components/ui/toast.ts";

test("toast deduplicates identical active messages and caps visible stack at 3", () => {
  dismiss();
  assert.equal(getSnapshot().length, 0);

  const id1 = toast.error("Failed to save");
  const id2 = toast.error("Failed to save");
  assert.equal(id1, id2);
  assert.equal(getSnapshot().length, 1);

  toast.info("Second notice");
  toast.warning("Third notice");
  assert.equal(getSnapshot().length, 3);

  toast.success("Fourth notice");
  const snap = getSnapshot();
  assert.equal(snap.length, 3);
  assert.deepEqual(
    snap.map((t) => t.message),
    ["Second notice", "Third notice", "Fourth notice"],
  );

  dismiss();
  assert.equal(getSnapshot().length, 0);
});
