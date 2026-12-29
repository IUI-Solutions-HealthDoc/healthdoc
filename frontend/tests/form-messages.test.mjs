import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { formMessage } from "../src/lib/form-messages.ts";

const say = (schema, value) => {
  const result = schema.safeParse(value, { error: (issue) => formMessage(issue).flatMap((part) => (typeof part === "string" ? part : Object.values(part))).join(" ") });
  return result.success ? null : result.error.issues[0].message;
};

test("a rule without a message of its own is said in plain words (QA 28 and 30 Dec 2026)", () => {
  assert.equal(say(z.number(), undefined), "forms.msg.fillThisIn");
  assert.equal(say(z.number(), Number.NaN), "forms.msg.fillThisIn");
  assert.equal(say(z.number(), "abc"), "forms.msg.enterANumber");
  assert.equal(say(z.number().int(), 1.5), "forms.msg.enterAWholeNumber");
  assert.equal(say(z.guid(), ""), "forms.msg.fillThisIn");
  assert.equal(say(z.guid(), "users.id"), "forms.msg.checkThisValue");
  assert.equal(say(z.string().min(5), "abc"), "forms.msg.writeAtLeast 5");
  assert.equal(say(z.string().max(2), "abc"), "forms.msg.writeAtMost 2");
  assert.equal(say(z.number().min(3), 1), "forms.msg.atLeast 3");
  assert.equal(say(z.enum(["a"]), "b"), "forms.msg.chooseOne");
  assert.equal(say(z.enum(["a"]), ""), "forms.msg.chooseOne");
});

test("a message given with the rule wins", () => {
  assert.equal(say(z.number().positive({ error: () => "Volume must be greater than 0" }), -1), "Volume must be greater than 0");
});
