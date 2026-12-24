import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, componentHarness, flush } from "./helpers/component-harness.mjs";

const noop = () => {};

/** Runs the real hook; `status` is what the server answers for the patient. */
async function openRecord({ status, tokenHasCode }) {
  const requests = [];
  const harness = componentHarness((dependencies) => {
    const { useBreakGlass } = compile(new URL("../src/features/doctor/hooks/useBreakGlass.ts", import.meta.url), {
      ...dependencies,
      "@/components/ui/toast": { toast: { success: noop, error: noop } },
      "@/lib/api": { ApiError: class extends Error {} },
      "@/lib/i18n": { useLocale: () => ({ t }) },
      "@/lib/auth/keycloak": { hasKeycloakMfaSession: () => tokenHasCode, stepUpWithKeycloak: noop },
      "../api": {
        checkRecordAccess: async (patient_id) => ({ patient_id, allowed: false, ...status }),
        requestBreakGlassGrant: async (body) => {
          requests.push(body);
          return { id: "grant", expires_at: "2099-01-01T00:00:00Z" };
        },
        revokeBreakGlassGrant: noop,
      },
    });
    return () => ({ type: "gate", props: useBreakGlass("patient-1") });
  });
  harness.render({});
  harness.effects();
  await flush();
  return { gate: harness.render({}).props, requests };
}
const t = (key) => key;

test("with MFA off a doctor can open emergency access without a code", async () => {
  const { gate, requests } = await openRecord({ status: { mfa_required: false }, tokenHasCode: false });
  assert.equal(gate.mfaSatisfied, true);
  assert.equal(await gate.requestAccess("Unconscious trauma patient"), null);
  assert.deepEqual(requests, [{ patient_id: "patient-1", justification: "Unconscious trauma patient" }]);
});

test("with MFA on the code is still asked for first", async () => {
  const { gate, requests } = await openRecord({ status: { mfa_required: true }, tokenHasCode: false });
  assert.equal(gate.mfaSatisfied, false);
  assert.equal(await gate.requestAccess("Unconscious trauma patient"), "doctor.toast.verifyKeycloakFirst");
  assert.deepEqual(requests, []);
  const verified = await openRecord({ status: { mfa_required: true }, tokenHasCode: true });
  assert.equal(verified.gate.mfaSatisfied, true);
});

test("a server that does not say is treated as asking for a code", async () => {
  const { gate } = await openRecord({ status: {}, tokenHasCode: false });
  assert.equal(gate.mfaSatisfied, false);
});
