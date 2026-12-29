import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import { apiErrorCode } from "../src/lib/api-error-policy.mjs";
import { en } from "../src/lib/i18n/messages/en.ts";

const page = new URL("../src/app/pharmacy/dispense/page.tsx", import.meta.url);
const picker = new URL("../src/features/pharmacy/WitnessPicker.tsx", import.meta.url);

class ApiError extends Error {
  constructor(code, message, payload) {
    super(message);
    this.code = code;
    this.payload = payload;
  }
}

const locale = {
  useLocale: () => ({ locale: "en", t }),
  translate: (key, _locale, values) => t(key, values),
};
function t(key, values = {}) {
  return Object.entries(values).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    en[key] ?? key,
  );
}

function mount({ controlled, createDispense, candidates = async () => [] }) {
  globalThis.window = { setTimeout: (run) => { void run(); return 1; }, clearTimeout: () => {} };
  const pass = ({ children }) => children;
  const view = componentHarness((base) => {
    const shared = {
      ...base,
      react: { ...base.react, Suspense: pass, useMemo: (make) => make(), useId: () => "witness" },
      "@/lib/i18n": locale,
      "@/lib/api": { ApiError, apiErrorCode, formatDateTime: String, newIdempotencyKey: () => "key-1" },
      "@/features/inventory/api": { listAdjustmentCandidates: candidates },
    };
    return compile(page, {
      ...shared,
      "next/link": { default: pass },
      "next/navigation": { useSearchParams: () => ({ get: () => "rx-1" }) },
      "@/components/common/PaediatricDoseNotice": { PaediatricDoseNotice: () => null },
      "@/components/common/ModuleCapabilityGate": { ModuleCapabilityGate: pass },
      "@/components/common/PageHeading": { PageHeading: () => null },
      "@/features/doctor/components/PatientAllergyBanner": { PatientAllergyBanner: () => null },
      "@/features/doctor/lib/formatters": { frequencyLabel: String, routeLabel: String },
      "@/lib/sex-label": { sexLabel: String },
      "@/lib/medicine-name": compile(new URL("../src/lib/medicine-name.ts", import.meta.url), {}),
      "@/features/pharmacy/dispense-status": compile(new URL("../src/features/pharmacy/dispense-status.ts", import.meta.url), {}),
      "@/features/pharmacy/ExpiryTracker": { ExpiryTracker: () => null },
      "@/features/pharmacy/WitnessPicker": compile(picker, shared),
      "@/lib/dates": { formatDate: String },
      "@/lib/format-quantity": { formatQuantity: String },
      "@/features/pharmacy/api": {
        createDispense,
        getPrescription: async () => ({
          id: "rx-1", patient_name: "Test Patient",
          items: [{ id: "line-1", medicine_item_id: "med-1", medicine_name: "Morphine", frequency: "BD", duration_days: 5 }],
        }),
        getPrescriptionDispenses: async () => ({
          prescription_id: "rx-1", dispensed_by_item: {}, course_by_item: { "line-1": "10" }, dispenses: [],
        }),
        searchMedicines: async () => ({
          items: [{ item_id: "med-1", name: "Morphine", is_controlled_drug: controlled, total_available_quantity: "50", batches: [] }],
        }),
      },
    }).default;
  });
  const draw = () => view.render({});
  const settle = async () => {
    for (let pass = 0; pass < 4; pass += 1) {
      draw();
      view.effects();
      await flush();
    }
    return draw();
  };
  const submit = (tree) => nodes(tree).findLast((node) => node.type === "button" && node.props.className?.includes("bg-primary"));
  const quantity = (tree) => nodes(tree).find((node) => node.type === "input" && node.props.type === "number");
  const verified = (tree) => nodes(tree).find((node) => node.type === "input" && node.props.type === "checkbox" && node.props.className === "mt-1");
  const search = (tree) => nodes(tree).find((node) => node.type === "input" && node.props.type === "search");
  return { settle, submit, quantity, verified, search };
}

async function nameWitness(desk) {
  desk.verified(await desk.settle()).props.onChange({ target: { checked: true } });
  desk.search(await desk.settle()).props.onChange({ target: { value: "asha" } });
  const tree = await desk.settle();
  nodes(tree).find((node) => node.type === "button" && content(node).includes("Asha Rao")).props.onClick();
  return desk.settle();
}

const asha = { id: "user-2", full_name: "Asha Rao", designation: "Pharmacist" };
const recorded = { status: "dispensed", version: 1, created_at: "now", items: [] };

test("a controlled drug cannot be submitted until a colleague is chosen", async () => {
  const sent = [];
  const desk = mount({
    controlled: true,
    candidates: async () => [asha],
    createDispense: async (body) => { sent.push(body); return recorded; },
  });
  let tree = await desk.settle();
  assert.match(content(tree), /Full course: 10\./);
  desk.quantity(tree).props.onChange({ target: { value: "2" } });
  tree = await desk.settle();
  desk.verified(tree).props.onChange({ target: { checked: true } });
  tree = await desk.settle();
  assert.equal(desk.submit(tree).props.disabled, true);

  tree = await nameWitness(desk);
  assert.match(content(tree), /Witness: Asha Rao/);
  assert.equal(desk.submit(tree).props.disabled, false);
  desk.submit(tree).props.onClick();
  await desk.settle();
  assert.equal(sent[0].controlled_drug_verified, true);
  assert.equal(sent[0].controlled_drug_witness_id, "user-2");
});

test("the witness fields appear when only the server knows the drug is controlled", async () => {
  const sent = [];
  const desk = mount({
    controlled: false,
    candidates: async () => [asha],
    createDispense: async (body) => {
      sent.push(body);
      if (body.controlled_drug_witness_id) return recorded;
      throw new ApiError(422, "Confirm the register entry.", { code: "controlled_verification_required" });
    },
  });
  desk.quantity(await desk.settle()).props.onChange({ target: { value: "2" } });
  let tree = await desk.settle();
  assert.equal(desk.search(tree), undefined);
  desk.submit(tree).props.onClick();
  tree = await nameWitness(desk);
  desk.submit(tree).props.onClick();
  await desk.settle();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].controlled_drug_witness_id, "user-2");
});

test("a failed colleague search is not shown as nobody found", async () => {
  const desk = mount({
    controlled: true,
    candidates: async () => { throw new ApiError(403, "You do not have permission to perform this action."); },
    createDispense: async () => recorded,
  });
  desk.quantity(await desk.settle()).props.onChange({ target: { value: "2" } });
  desk.search(await desk.settle()).props.onChange({ target: { value: "asha" } });
  const text = content(await desk.settle());
  assert.match(text, /You do not have permission/);
  assert.doesNotMatch(text, /No other active colleague/);
});
