import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, nodes } from "./helpers/component-harness.mjs";

const dates = compile(new URL("../src/lib/dates.ts", import.meta.url), {});
const age = compile(new URL("../src/lib/format-age.ts", import.meta.url), { "@/lib/i18n": { translate: (k) => k } });
const component = (name, extra = {}) => componentHarness((react) => compile(
  new URL(`../src/features/forms/components/${name}.tsx`, import.meta.url), {
    ...react, "@/lib/api": { formatDateTime: (iso) => iso }, "@/lib/dates": dates, "@/lib/format-age": age,
    "@/components/ui/Button": { Button: "button" }, "@/components/ui/Modal": { Modal: "modal" },
    "lucide-react": { ChevronRight: "svg", FlaskConical: "svg", Pill: "svg", Radio: "svg" }, ...extra,
  })[name]);

test("a filled form reads as questions and answers, keeping an answer whose question is gone", () => {
  const tree = component("SubmissionCard").render({
    forms: [],
    submission: {
      id: "0f3c", form_id: "f1", submitted_at: "2026-12-25T06:00:00Z", submitted_by_name: "Nurse Rekha",
      form_title: "Pre-anaesthesia check",
      fields_schema: [
        { id: "npo", label: "Hours fasted", type: "number" },
        { id: "ok", label: "Consent signed", type: "checkbox" },
        { id: "asa", label: "Fitness", type: "select", options: [{ label: "Fit", value: "fit" }] },
        { id: "seen", label: "Seen on", type: "date" },
        { id: "note", label: "Notes", type: "text" },
      ],
      form_data: { npo: 0, ok: false, asa: "fit", seen: "2026-12-24", old_question: "kept" },
    },
  });
  const pairs = nodes(tree).filter((n) => n.type === "dl").flatMap((n) => nodes(n))
    .filter((n) => n.type === "dt" || n.type === "dd").map((n) => content(n).trim());
  assert.deepEqual(pairs, [
    "Hours fasted", "0", "Consent signed", "No", "Fitness", "Fit", "Seen on", "24 Dec 2026", "Notes", "Not answered",
    "Old question", "kept",
  ]);
  assert.match(content(tree), /Pre-anaesthesia check/);
  assert.match(content(tree), /Nurse Rekha/);
});

test("order sets open without a patient, and none set up is said in words", () => {
  const modal = component("ClinicalOrderSetsModal");
  assert.match(content(modal.render({ onClose() {}, orderSets: [] })), /No order sets have been set up/);
});
