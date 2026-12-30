import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

const source = (file) => new URL(`../src/features/receptionist/${file}`, import.meta.url);
const sample = (id, name) => ({
  id, token_number: "123", patient_id: "patient-" + id, patient_name: name,
  patient_uhid: "TEST-" + id, patient_thid: null, abha_address: "synthetic@sbx", abha_number: null,
  mobile: null, status: "active", counter: null, checked_in_at: null,
  created_at: "2026-09-20T00:00:00Z", expires_at: "2099-01-01T00:00:00Z",
  profile_data: { full_name: name, gender: "unknown" },
});
const props = { isOpen: true, onClose() {} };
let keys = 0;
const counterField = (tree) => nodes(tree).find((node) => node.type === "select" && node.props.name === "counter");
const button = (tree, text) => nodes(tree).find((node) => node.type === "button" && content(node).includes(text));
function harness(api, { counters = ["Desk 1", "Desk 2"], counter = null } = {}) {
  return componentHarness((runtime) => compile(source("ScanShareDeskModal.tsx"), {
    ...runtime, "react-dom": { createPortal: (element) => element },
    "react-qr-code": { default: "QRCode" }, "@/components/ui/Modal": { Modal: "Modal" },
    "@/lib/api": { formatDateTime: (value) => value, newIdempotencyKey: () => `key-${++keys}` },
    "./StartVisit": { StartVisit: "StartVisit" }, "./api": api,
    "./useDeskCounter": { useDeskCounter: () => ({ counters, counter, setCounter() {} }) },
  }).ScanShareDeskModal);
}

test("Scan-and-Share adapter accepts the real array and writes the exact counter contract", async () => {
  let result = [sample("ticket-A", "Synthetic A")];
  const calls = [];
  const api = compile(source("api.ts"), {
    "@/lib/api": { api: async (...args) => { calls.push(args); return result; } },
    "./patientValidation": {},
  });
  assert.deepEqual(await api.listScanShareTickets("all"), result);
  assert.match(calls[0][0], /status=all&limit=100$/);
  await api.checkInScanShareTicket("immutable-ticket-id", "Desk A", "check-in-key");
  assert.equal(calls[1][0], "/abdm/scan-share/tickets/immutable-ticket-id/check-in");
  assert.deepEqual(JSON.parse(calls[1][1].body), { counter: "Desk A" });
  assert.equal(calls[1][1].idempotencyKey, "check-in-key");
  await api.checkInScanShareTicket("immutable-ticket-id", null, "check-in-key");
  assert.deepEqual(JSON.parse(calls[2][1].body), { counter: null });
  result = { items: [] };
  await assert.rejects(api.listScanShareTickets(), /Unexpected reception-ticket response/);
});

test("real ticket fields render, check-in reads back the same ticket, and visit handoff uses its bound patient", async () => {
  const ticket = sample("ticket-A", "Synthetic A"), calls = [];
  let persisted = ticket;
  const h = harness({
    listScanShareTickets: async () => [ticket],
    checkInScanShareTicket: async (...args) => {
      calls.push(args);
      persisted = { ...ticket, status: "checked_in", counter: args[1], checked_in_at: "2026-09-20T01:00:00Z" };
      return { ticket_id: ticket.id };
    },
    getScanShareTicket: async (id) => { assert.equal(id, ticket.id); return persisted; },
  });
  h.render(props); h.effects(); await flush();
  let tree = h.render(props);
  button(tree, "Synthetic A").props.onClick();
  tree = h.render(props);
  assert.match(content(tree), /unknown\s+·\s+Not provided/); // Never fabricate Jan 1 from missing DOB.
  assert.equal(button(tree, "Check in").props.disabled, true, "the desk must say which counter it is");
  counterField(tree).props.onChange({ target: { value: "Desk 2" } });
  tree = h.render(props);
  const form = nodes(tree).find((n) => n.type === "form" && content(n).includes("Actual reception counter"));
  await form.props.onSubmit({ preventDefault() {} });
  tree = h.render(props);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["ticket-A", "Desk 2"]);
  assert.match(calls[0][2], /^key-\d+$/);
  const visit = nodes(tree).find((n) => n.type === "StartVisit");
  assert.deepEqual(visit.props.patient, { id: "patient-ticket-A", full_name: "Synthetic A", uhid: "TEST-ticket-A", thid: null });
  assert.match(content(tree), /Reception check-in saved/);
  assert.doesNotMatch(content(tree), /NABH Accredited|ABDM Integrated|Fill Registration Form/);
});

test("a retried check-in reuses its key; a changed counter gets a new one", async () => {
  const ticket = sample("ticket-R", "Retry Patient"), calls = [];
  let failures = 2;
  const h = harness({
    listScanShareTickets: async () => [ticket],
    checkInScanShareTicket: async (...args) => {
      calls.push(args);
      if (failures > 0) { failures -= 1; throw new Error("Network failure"); }
      return { ticket_id: ticket.id };
    },
    getScanShareTicket: async () => ({ ...ticket, status: "checked_in" }),
  });
  h.render(props); h.effects(); await flush();
  let tree = h.render(props);
  button(tree, "Retry Patient").props.onClick();
  const submitWith = async (value) => {
    tree = h.render(props);
    counterField(tree).props.onChange({ target: { value } });
    tree = h.render(props);
    await nodes(tree).find((n) => n.type === "form" && content(n).includes("Actual reception counter"))
      .props.onSubmit({ preventDefault() {} });
  };
  await submitWith("Desk 1");
  await submitWith("Desk 1");
  assert.equal(calls.length, 2);
  assert.equal(calls[1][2], calls[0][2], "an unchanged retry must replay the same request");

  await submitWith("Desk 2");
  assert.equal(calls.length, 3);
  assert.notEqual(calls[2][2], calls[0][2], "a different counter is a different request");
});

test("a hospital without counters is asked for none and checks in without one", async () => {
  const ticket = sample("ticket-N", "One Desk"), calls = [];
  let persisted = ticket;
  const h = harness({
    listScanShareTickets: async () => [ticket],
    checkInScanShareTicket: async (...args) => {
      calls.push(args);
      persisted = { ...ticket, status: "checked_in", checked_in_at: "2026-12-30T01:00:00Z" };
      return { ticket_id: ticket.id };
    },
    getScanShareTicket: async () => persisted,
  }, { counters: [] });
  h.render(props); h.effects(); await flush();
  button(h.render(props), "One Desk").props.onClick();
  let tree = h.render(props);
  assert.equal(counterField(tree), undefined);
  const checkIn = nodes(tree).find((n) => n.type === "form" && content(n).includes("Check in"));
  await checkIn.props.onSubmit({ preventDefault() {} });
  assert.equal(calls[0][1], null);
  tree = h.render(props);
  assert.match(content(tree), /Reception check-in saved/);
  assert.doesNotMatch(content(tree), /Counter:/);
});

test("the counter chosen for this desk is filled in", async () => {
  const h = harness({ listScanShareTickets: async () => [sample("ticket-D", "Known Desk")] }, { counter: "Desk 2" });
  h.render(props); h.effects(); await flush();
  button(h.render(props), "Known Desk").props.onClick();
  const tree = h.render(props);
  assert.equal(counterField(tree).props.value, "Desk 2");
  assert.equal(button(tree, "Check in").props.disabled, false);
});

test("late lookup cannot replace a newer selected patient, and reopening discards old state", async () => {
  let resolveLookup;
  const a = sample("A", "Synthetic A"), b = sample("B", "Synthetic B");
  const h = harness({
    listScanShareTickets: async () => [a, b],
    getScanShareTicket: () => new Promise((resolve) => { resolveLookup = resolve; }),
  });
  h.render(props); h.effects(); await flush();
  let tree = h.render(props);
  nodes(tree).find((n) => n.type === "input").props.onChange({ target: { value: "123" } });
  tree = h.render(props);
  const lookup = nodes(tree).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
  button(tree, "Synthetic B").props.onClick();
  resolveLookup(a); await lookup;
  tree = h.render(props);
  const selected = nodes(tree).find((n) => n.props["aria-label"] === "Selected reception ticket");
  assert.match(content(selected), /Synthetic B/);
  assert.doesNotMatch(content(selected), /Synthetic A/);
  h.render({ ...props, isOpen: false }); h.effects();
  tree = h.render(props);
  assert.match(content(tree), /Select and confirm the patient/);
});

test("a late old-filter list cannot replace the current queue", async () => {
  const requests = [];
  const h = harness({ listScanShareTickets: (filter) => new Promise((resolve) => requests.push({ filter, resolve })) });
  let tree = h.render(props); h.effects();
  nodes(tree).find((n) => n.type === "select").props.onChange({ target: { value: "checked_in" } });
  h.render(props); h.effects();
  requests[1].resolve([sample("B", "Current Queue")]); await flush();
  requests[0].resolve([sample("A", "Stale Queue")]); await flush();
  tree = h.render(props);
  assert.match(content(tree), /Current Queue/);
  assert.doesNotMatch(content(tree), /Stale Queue/);
});

test("expired tickets cannot check in and read-back failure never claims confirmation", async () => {
  const expired = { ...sample("A", "Expired Patient"), expires_at: "2000-01-01T00:00:00Z" };
  const h = harness({ listScanShareTickets: async () => [expired] });
  h.render(props); h.effects(); await flush();
  let tree = h.render(props);
  button(tree, "Expired Patient").props.onClick();
  tree = h.render(props);
  assert.match(content(tree), /This ticket has expired/);
  assert.equal(button(tree, "Check in"), undefined);

  const active = sample("B", "Active Patient");
  const h2 = harness({
    listScanShareTickets: async () => [active],
    checkInScanShareTicket: async () => ({ ticket_id: active.id }),
    getScanShareTicket: async () => { throw new Error("Network failure"); },
  });
  h2.render(props); h2.effects(); await flush();
  tree = h2.render(props); button(tree, "Active Patient").props.onClick();
  tree = h2.render(props);
  counterField(tree).props.onChange({ target: { value: "Desk 1" } });
  tree = h2.render(props);
  await nodes(tree).find((n) => n.type === "form" && content(n).includes("Actual reception counter")).props.onSubmit({ preventDefault() {} });
  tree = h2.render(props);
  assert.match(content(tree), /was saved but read-back failed/);
  assert.equal(nodes(tree).find((n) => n.type === "StartVisit"), undefined);
});
