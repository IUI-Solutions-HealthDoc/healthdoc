import assert from "node:assert/strict";
import test from "node:test";

import { printDocument, PrintWindowBlocked } from "../src/lib/print-document.ts";

function fakeWindow() {
  const calls = [];
  return {
    calls,
    document: {
      open: () => calls.push("open"),
      write: (html) => calls.push(`write:${html}`),
      close: () => calls.push("done"),
    },
    focus: () => calls.push("focus"),
    print: () => calls.push("print"),
    close: () => calls.push("closed"),
  };
}

test("the window opens inside the click, before the report is requested", async () => {
  const target = fakeWindow();
  const order = [];
  globalThis.window = {
    open: (...args) => {
      order.push(["open", ...args]);
      return target;
    },
  };
  await printDocument(async () => {
    order.push(["load"]);
    return "<p>report</p>";
  });
  assert.deepEqual(order.map(([step]) => step), ["open", "load"]);
  assert.ok(!order[0].slice(1).some((arg) => /noopener|noreferrer/.test(arg)), "noopener returns no window to write to");
  assert.deepEqual(target.calls, ["open", "write:<p>report</p>", "done", "focus", "print"]);
});

test("a refused report closes the empty window and reports the reason", async () => {
  const target = fakeWindow();
  globalThis.window = { open: () => target };
  await assert.rejects(
    printDocument(async () => {
      throw new Error("No result available");
    }),
    /No result available/,
  );
  assert.deepEqual(target.calls, ["closed"]);
});

test("a blocked pop-up is reported, not ignored", async () => {
  globalThis.window = { open: () => null };
  let requested = false;
  await assert.rejects(
    printDocument(async () => {
      requested = true;
      return "";
    }),
    PrintWindowBlocked,
  );
  assert.equal(requested, false);
});
