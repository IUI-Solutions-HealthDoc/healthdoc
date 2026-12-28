import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, flush } from "./helpers/component-harness.mjs";

const source = new URL("../src/features/queue-display/useQueueStream.ts", import.meta.url);
const call = (token) => ({ queue_id: "Q1", token_display: token, doctor_name: "Dr A", room_number: "1" });
const board = (items) => ({ ok: true, json: async () => ({ data: {
  items, waiting_by_queue: [], hospital_name: "District Hospital", timezone: "Asia/Kolkata", department_name: "General Medicine",
} }) });

/** Runs the real hook with a fake server, stream and timers. */
function wall() {
  const streams = [], reads = [], timers = [];
  class EventSource {
    static CLOSED = 2;
    constructor(url) { this.url = url; this.readyState = 0; streams.push(this); }
    close() { this.readyState = 2; }
  }
  const before = { EventSource: globalThis.EventSource, fetch: globalThis.fetch, window: globalThis.window };
  globalThis.EventSource = EventSource;
  globalThis.fetch = () => new Promise((resolve) => reads.push(resolve));
  globalThis.window = {
    setInterval: () => 0, clearInterval() {}, clearTimeout() {},
    setTimeout: (run, wait) => { timers.push({ run, wait }); return timers.length; },
  };
  let hook;
  const ui = componentHarness((deps) => {
    const { useQueueStream } = compile(source, deps);
    return function Probe() { hook = useQueueStream("D1"); return null; };
  });
  const state = () => { ui.render({}); return hook; };
  state(); ui.effects();
  return { state, streams, reads, timers, restore: () => Object.assign(globalThis, before) };
}

test("a stream the server refused is opened again, slower each time, and the board is read anew", async () => {
  const screen = wall();
  try {
    screen.streams[0].onopen(); screen.reads[0](board([call("GM-001")])); await flush();
    assert.equal(screen.state().status, "live");

    screen.streams[0].readyState = 0; screen.streams[0].onerror();
    assert.equal(screen.timers.length, 0, "the browser retries a dropped connection itself");

    screen.streams[0].readyState = 2; screen.streams[0].onerror();
    assert.equal(screen.state().status, "reconnecting");
    assert.equal(screen.state().serving.Q1.token_display, "GM-001", "the last call stays on the wall");
    screen.timers[0].run();
    screen.streams[1].readyState = 2; screen.streams[1].onerror();
    assert.ok(screen.timers[1].wait > screen.timers[0].wait);

    screen.timers[1].run(); screen.streams[2].onopen();
    screen.reads.at(-1)(board([call("GM-004")])); await flush();
    assert.equal(screen.state().status, "live");
    assert.equal(screen.state().serving.Q1.token_display, "GM-004");
  } finally { screen.restore(); }
});

test("an older read arriving late does not wipe a newer call", async () => {
  const screen = wall();
  try {
    screen.streams[0].onopen();
    screen.streams[0].onmessage({ data: JSON.stringify({ event_type: "token_called", payload: call("GM-002") }) });
    screen.reads[1](board([call("GM-002")])); await flush();
    screen.reads[0](board([])); await flush();
    assert.equal(screen.state().serving.Q1.token_display, "GM-002");
    assert.equal(screen.state().heading.hospital_name, "District Hospital");
  } finally { screen.restore(); }
});
