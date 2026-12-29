import assert from "node:assert/strict";
import test from "node:test";
import { compile } from "./helpers/component-harness.mjs";

const source = (path) => new URL(`../src/${path}`, import.meta.url);
const roles = ["SUPERADMIN", "ADMIN", "HOD", "SUPERVISOR", "AUDITOR", "DOCTOR", "NURSE", "PHARMACIST", "LAB_TECH", "RADIOLOGY_TECH", "EMERGENCY", "BILLING", "RECEPTIONIST", "PATIENT", "MONITOR"];

/** The app's sign-in start with a Keycloak whose n-th instance answers as told; "never" stays silent. */
function signIn(t, answers) {
  const old = { window: globalThis.window, document: globalThis.document, url: process.env.NEXT_PUBLIC_KEYCLOAK_URL };
  process.env.NEXT_PUBLIC_KEYCLOAK_URL = "/auth";
  globalThis.window = { location: { origin: "https://healthdoc.test", href: "https://healthdoc.test/billing" } };
  const seen = { instances: [], framesRemoved: 0, tokens: [], logins: [] };
  globalThis.document = { querySelectorAll: () => [{ remove: () => { seen.framesRemoved += 1; } }] };
  t.after(() => {
    globalThis.window = old.window;
    globalThis.document = old.document;
    if (old.url === undefined) delete process.env.NEXT_PUBLIC_KEYCLOAK_URL; else process.env.NEXT_PUBLIC_KEYCLOAK_URL = old.url;
  });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class Keycloak {
    constructor() { this.number = seen.instances.push(this); this.token = `token-${this.number}`; }
    init() {
      if (this.started) return Promise.reject(new Error("can only be initialized once"));
      this.started = true;
      const answer = answers[this.number - 1];
      return answer === "never" ? new Promise(() => {}) : Promise.resolve(answer);
    }
    async login() { seen.logins.push(this.number); }
  }
  const auth = compile(source("lib/auth/keycloak.ts"), {
    "keycloak-js": { default: Keycloak },
    "@/config/roles": { ROLES: Object.fromEntries(roles.map((r) => [r, r.toLowerCase()])) },
    "@/lib/api": { setAccessToken: (token) => seen.tokens.push(token), setTokenRefresher() {} },
    "@/lib/auth/return-url": compile(source("lib/auth/return-url.ts"), {}),
  });
  const wait = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    t.mock.timers.tick(20_000);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  return { auth, seen, wait };
}

test("a silent sign-in that gets no answer is tried once more, not waited for", async (t) => {
  const { auth, seen, wait } = signIn(t, ["never", true]);
  const started = auth.initKeycloak();
  await wait();
  assert.equal(await started, true);
  assert.equal(seen.instances.length, 2);
  assert.equal(seen.framesRemoved, 1);
  assert.deepEqual(seen.tokens, ["token-2"]);
});

test("with no answer twice the sign-in page opens, and its button still works", async (t) => {
  const { auth, seen, wait } = signIn(t, ["never", "never"]);
  const started = auth.initKeycloak();
  await wait();
  await wait();
  assert.equal(await started, false);
  assert.equal(seen.instances.length, 2);
  await auth.loginWithKeycloak();
  assert.deepEqual(seen.logins, [2]);
  assert.deepEqual(seen.tokens, []);
});

test("an answer in time starts one session", async (t) => {
  const { auth, seen } = signIn(t, [true]);
  assert.deepEqual(await Promise.all([auth.initKeycloak(), auth.initKeycloak()]), [true, true]);
  assert.equal(seen.instances.length, 1);
  assert.equal(seen.framesRemoved, 0);
});
