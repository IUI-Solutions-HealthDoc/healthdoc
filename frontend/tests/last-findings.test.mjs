import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

const source = (path) => new URL(`../src/${path}`, import.meta.url);

test("the audit trail names records in words", () => {
  const { resourceLabel } = compile(source("features/audit-viewer/lib/formatters.ts"), {
    "@/lib/dates": { FACILITY_TIME_ZONE: "Asia/Kolkata" },
  });
  assert.equal(resourceLabel("mch_anc_visits"), "Antenatal visits");
  assert.equal(resourceLabel("lab_order_items"), "Lab order items");
  assert.equal(resourceLabel("abdm_hiu_hi_requests"), "ABDM HIU HI requests");
});

test("money figures carry the rupee sign, others stay as they were", () => {
  const { formatKpiValue, kpiUnit } = compile(source("lib/kpi.ts"), {});
  assert.equal(formatKpiValue("0.0000", "REVENUE_COLLECTED"), "₹0");
  assert.equal(formatKpiValue("125000.5000", "REVENUE_COLLECTED"), "₹1,25,000.5");
  assert.equal(kpiUnit("REVENUE_COLLECTED"), undefined);
  assert.equal(formatKpiValue("37.3333", "BED_OCCUPANCY_RATE"), "37.3");
});

test("parts of a page that ask for the signed-in user together share one request", async () => {
  let calls = 0;
  let fail = false;
  const { getMe } = compile(source("features/session/api.ts"), {
    "@/lib/api": { api: async () => { calls += 1; if (fail) throw new Error("down"); return { id: calls }; } },
  });
  assert.deepEqual(await Promise.all([getMe(), getMe(), getMe()]), [{ id: 1 }, { id: 1 }, { id: 1 }]);
  // A later read is a new one, so a changed name shows; also after a failure.
  assert.deepEqual(await getMe(), { id: 2 });
  fail = true;
  await assert.rejects(getMe());
  fail = false;
  assert.deepEqual(await getMe(), { id: 4 });
});

test("the consent form starts without a purpose and can't be saved until one is chosen", async () => {
  const saved = [];
  const purposes = [
    { id: "p-1", purpose_code: "clinical_review", is_active: true, default_expiry_days: 30 },
    { id: "p-2", purpose_code: "research", is_active: true, default_expiry_days: null },
  ];
  const h = componentHarness((runtime) => compile(source("features/consent/components/ConsentGrantForm.tsx"), {
    ...runtime,
    "@/lib/api": { ApiError: class extends Error {}, api: async () => ({ age_years: 40 }) },
    "@/lib/dates": { FACILITY_TIME_ZONE: "Asia/Kolkata", localToday: () => "2026-12-30" },
    "@/lib/useRetryKey": { useRetryKey: () => ({ keyFor: () => "key", saved: () => {} }) },
    "@/providers/auth-provider": { useAuth: () => ({ user: { roles: ["receptionist"] } }) },
    "../api": {
      createConsentRecord: async (_patient, decision) => { saved.push(decision); return { id: "c-1" }; },
      listConsentPurposes: async () => purposes,
    },
    "../i18nLabels": {
      consentChannelFormLabel: (_t, value) => value,
      consentPurposeLabel: (_t, code) => code,
      isTreatmentConsent: () => false,
    },
  }).ConsentGrantForm);
  const props = { patientId: "patient-1", onCreated: () => {} };
  h.render(props); h.effects(); await flush();
  let tree = h.render(props);
  const purpose = () => nodes(tree).find((n) => n.props?.name === "purpose_id");
  const save = () => nodes(tree).find((n) => n.type === "button" && n.props.type === "submit");

  assert.equal(purpose().props.value, "");
  assert.match(content(purpose()), /^Choose a purpose/);
  assert.equal(nodes(tree).find((n) => n.props?.name === "expires_on").props.value, "");
  assert.equal(save().props.disabled, true);

  purpose().props.onChange({ target: { value: "p-1" } });
  tree = h.render(props);
  assert.equal(save().props.disabled, false);
  nodes(tree).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
  await flush();
  assert.equal(saved[0].purpose_id, "p-1");
});
