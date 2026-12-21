import test from "node:test";
import assert from "node:assert/strict";
import { compile } from "./helpers/component-harness.mjs";

class FakeApiError extends Error {
  constructor(status, payload) {
    super(payload?.message ?? `HTTP ${status}`);
    this.status = status;
    this.payload = payload;
  }
}

const { en } = compile(new URL("../src/lib/i18n/messages/en.ts", import.meta.url), {});
const { hi } = compile(new URL("../src/lib/i18n/messages/hi.ts", import.meta.url), {});
const { formatDate } = compile(new URL("../src/lib/dates.ts", import.meta.url), {});
const formatters = compile(new URL("../src/features/monitor/formatters.ts", import.meta.url), {
  "@/lib/api": { ApiError: FakeApiError },
});

function makeT(dict) {
  return (key, params) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

test("formatStockQuantity strips trailing zero decimals and preserves real decimals", () => {
  assert.equal(formatters.formatStockQuantity("0.000000"), "0");
  assert.equal(formatters.formatStockQuantity("6.00"), "6");
  assert.equal(formatters.formatStockQuantity("1.00"), "1");
  assert.equal(formatters.formatStockQuantity("16.00"), "16");
  assert.equal(formatters.formatStockQuantity("1234.00"), "1,234");
  assert.equal(formatters.formatStockQuantity("1.50"), "1.5");
  assert.equal(formatters.formatStockQuantity(null), "—");
});

test("formatMonitorReasons localizes structured status reasons in English and Hindi", () => {
  const items = [
    { code: "medicines_short", count: 27 },
    { code: "critical_machines_down", count: 1 },
  ];
  assert.equal(
    formatters.formatMonitorReasons(items, [], makeT(en)),
    "27 medicines below reorder level; 1 critical machine not working",
  );
  const hiText = formatters.formatMonitorReasons(items, [], makeT(hi));
  assert.match(hiText, /27 दवाएँ पुनः-ऑर्डर स्तर से नीचे/);
  assert.match(hiText, /1 महत्वपूर्ण मशीन खराब/);
});

test("formatShiftList, formatDosageForm, and bucket formatters localize cleanly in Hindi", () => {
  const tHi = makeT(hi);
  const tEn = makeT(en);
  assert.equal(formatters.formatShiftList("morning, evening", tHi), "सुबह, शाम");
  assert.equal(formatters.formatDosageForm("injection", tHi), "इंजेक्शन");
  assert.equal(formatters.formatDosageForm("consumable", tHi), "उपभोग्य सामग्री");
  assert.equal(formatters.formatDosageForm("fluid", tHi), "फ़्लूइड");
  assert.equal(formatters.formatDosageForm("reagent", tHi), "रीएजेंट");
  assert.equal(formatters.formatDosageForm("blood_component", tHi), "रक्त घटक");
  assert.equal(formatters.formatHousekeepingTask("terminal_clean", tHi), "टर्मिनल सफ़ाई");
  assert.equal(formatters.formatHousekeepingTask("linen_change", tHi), "लिनन बदलाव");
  assert.equal(formatters.formatHousekeepingTask("other", tHi), "अन्य");
  assert.equal(formatters.formatDietType("tube_feed", tHi), "ट्यूब फ़ीड");
  assert.equal(formatters.formatDietType("clear_liquid", tHi), "साफ़ तरल आहार");
  assert.equal(formatters.formatExpiryBucket("0-30 days", tHi), "0–30 दिन");
  assert.equal(formatters.formatExpiryBucket("over a year", tHi), "1 वर्ष से अधिक");
  assert.equal(formatters.formatWaitBucket("under 15 min", tHi), "15 मिनट से कम");
  assert.equal(formatters.formatStayBucket("1 day", tHi), "1 दिन");
  assert.equal(formatters.formatWaitDuration(45, tEn), "45 min");
  assert.equal(formatters.formatWaitDuration(185, tEn), "3h 5m");
  assert.equal(formatters.formatWaitDuration(29747, tEn), "20d 15h");
  assert.equal(formatters.formatWaitDuration(29747, tHi), "20 दिन 15 घंटे");
});

test("formatMonitorError maps 422/403 domain codes into localized copy", () => {
  const tEn = makeT(en);
  const tHi = makeT(hi);
  const err = new FakeApiError(422, { code: "facility_required", message: "Choose a facility" });
  assert.equal(formatters.formatMonitorError(err, "fallback", tHi), hi["monitor.err.facilityRequired"]);

  const scopeErr = new FakeApiError(403, {
    code: "monitor_scope_missing",
    message: "You do not have permission to perform this action.",
  });
  assert.match(formatters.formatMonitorError(scopeErr, "fallback", tEn), /superadmin/i);
  assert.match(formatters.formatMonitorError(scopeErr, "fallback", tHi), /सुपरएडमिन/);
});

test("formatDate localizes ISO expiry dates for English and Hindi", () => {
  assert.equal(formatDate("2027-05-31", "en"), "31 May 2027");
  assert.equal(formatDate("2027-05-31", "hi"), "31 मई 2027");
});

test("Hindi dictionary standardizes monitor terminology and fixes Superadmin copy drift", () => {
  assert.equal(hi["monitor.tab.pharmacy"], "फार्मेसी स्टॉक");
  assert.equal(hi["monitor.colStockQr"], "फार्मेसी QR");
  assert.equal(hi["diagnostics.pending"], "लंबित");
  assert.equal(hi["monitor.rec.facility"], "सुविधा");
  assert.equal(hi["monitor.svc.machinesDown"], "खराब मशीनें");
  assert.equal(hi["monitor.svc.task.routine_clean"], "नियमित सफ़ाई");
  assert.doesNotMatch(hi["monitor.thresholds"], /रोगियों/);
  assert.ok(hi["stock.disclaimerNote"]);
  assert.doesNotMatch(en["platform.officersIntro"], /never names/i);
  assert.doesNotMatch(hi["platform.officersIntro"], /नाम नहीं/);
});
