import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";

class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const source = (path) => new URL(`../src/${path}`, import.meta.url);
/** The shared dialog with its footer in the tree, so its buttons can be found. */
const Modal = ({ title, children, actions, loading }) => ({
  type: "dialog", props: { title, children: [children, loading ? null : actions] },
});
const mui = (...names) => Object.fromEntries(names.map((name) => [`@mui/material/${name}`, { default: name }]));

/** Reads and drives one rendered component. */
function driver(ui, props) {
  const all = () => nodes(ui.render(props));
  const field = (label) => all().find((node) => node.props?.label === label);
  const button = (label) => all().find((node) =>
    ["Button", "button", "IconButton"].includes(node.type) &&
    [node.props["aria-label"], content(node).replace(/\s+/g, " ").trim()].includes(label));
  return {
    all,
    field,
    button,
    text: () => content(ui.render(props)).replace(/\s+/g, " "),
    type: (label, value) => field(label).props.onChange({ target: { value } }),
    press: (label) => button(label).props.onClick(),
    async settle() {
      ui.render(props);
      ui.effects();
      await flush();
      await flush();
    },
  };
}

// ---------------------------------------------------------------- tariff form

const VALID = {
  "Charge code": "LAB-CBC-01", Description: "Complete blood count", Category: "lab",
  "Unit price (₹)": "350.5", "Effective from": "2030-01-10",
};

function tariffForm(outcomes, revision = null) {
  const sent = [];
  let keys = 0;
  const closed = [];
  const { tariffFormSchema } = compile(source("features/billing/lib/tariff-form.ts"), { zod: { z } });
  const ui = componentHarness((runtime) => compile(source("features/billing/components/TariffForm.tsx"), {
    ...runtime,
    "@mui/material": Object.fromEntries(
      ["Alert", "Button", "MenuItem", "Stack", "TextField", "Typography"].map((name) => [name, name]),
    ),
    "@/components/ui/Modal": { Modal },
    "@/lib/api": { ApiError, formatMoney: (value) => `₹${value}`, newIdempotencyKey: () => `key-${++keys}` },
    "@/lib/dates": compile(source("lib/dates.ts"), {}),
    "../api/chargeMaster": {
      createTariff: async (payload, key) => {
        sent.push({ payload, key });
        const outcome = outcomes.shift();
        if (outcome instanceof Error) throw outcome;
      },
    },
    "../lib/labels": { CHARGE_CATEGORIES: ["lab"], chargeCategoryLabel: (_t, code) => code },
    "../lib/tariff-form": { tariffFormSchema },
  }).TariffForm);
  const form = driver(ui, { revision, onClose: () => closed.push(true), onSaved: () => closed.push("saved") });
  return { ...form, sent, closed, fill: (values) => Object.entries(values).forEach(([label, value]) => form.type(label, value)) };
}

test("a refused tariff can be corrected and is sent again as a new request", async () => {
  for (const code of [400, 409, 422]) {
    const form = tariffForm([new ApiError(code, "Existing tariff ranges overlap this revision."), undefined]);
    form.fill(VALID);
    form.press("Review tariff");
    await form.press("Save tariff version");
    await flush();
    assert.match(form.text(), /Existing tariff ranges overlap this revision\./);
    assert.doesNotMatch(form.text(), /may have completed/, "Nothing was saved, so nothing to check");
    assert.equal(form.button("Save tariff version"), undefined);
    assert.ok(form.button("Cancel"));

    form.press("Back to edit");
    assert.equal(form.field("Charge code").props.value, "LAB-CBC-01");
    assert.doesNotMatch(form.text(), /overlap/, "The old refusal must not sit above the corrected form");
    form.type("Effective from", "2030-02-01");
    form.press("Review tariff");
    await form.press("Save tariff version");
    await flush();
    assert.equal(form.sent[1].payload.effective_from, "2030-02-01");
    assert.equal(form.sent[1].payload.unit_price, "350.50");
    assert.notEqual(form.sent[1].key, form.sent[0].key, "A reused key would be refused for a changed body");
    assert.deepEqual(form.closed, ["saved"]);
  }
});

test("a tariff save with an unknown outcome sends the user to the catalogue", async () => {
  for (const failure of [new ApiError(503, "Service unavailable"), new TypeError("Failed to fetch")]) {
    const form = tariffForm([failure]);
    form.fill(VALID);
    form.press("Review tariff");
    await form.press("Save tariff version");
    await flush();
    const lines = form.all().find((node) => node.type === "Alert").props.children.filter(Boolean);
    assert.match(form.text(), /may have completed/);
    assert.equal(lines.length, 2, "The server message and the hint are separate lines");
    assert.ok(form.button("Close and check catalogue"));
    assert.equal(form.button("Back to edit"), undefined, "Editing now could create the tariff twice");
    assert.equal(form.button("Save tariff version"), undefined);
  }
});

test("the tariff form marks what is required and clears an error as it is fixed", () => {
  const form = tariffForm([]);
  form.press("Review tariff");
  const today = compile(source("lib/dates.ts"), {}).localToday();
  assert.equal(form.field("Effective from").props.value, today, "a new price starts today unless told otherwise");
  assert.equal(form.field("Effective from").props.required, true);
  for (const label of Object.keys(VALID).filter((name) => name !== "Effective from")) {
    assert.equal(form.field(label).props.required, true, label);
    assert.equal(form.field(label).props.error, true, label);
    assert.equal(form.field(label).props.slotProps.inputLabel.shrink, true, label);
  }
  form.type("Charge code", "L");
  assert.equal(form.field("Charge code").props.error, false);
  assert.equal(form.field("Description").props.error, true, "Only the edited field is cleared");
});

test("a revision cannot start on or before the version it replaces", () => {
  const form = tariffForm([], {
    charge_code: "LAB", description: "Lab", description_hi: null, charge_category: "lab",
    unit_price: "10.00", effective_from: "2028-02-28", scheme_code: null,
  });
  assert.equal(form.field("Effective from").props.slotProps.htmlInput.min, "2028-02-29");
  form.type("Unit price (₹)", "11");
  form.type("Effective from", "2028-02-28");
  form.press("Review tariff");
  assert.equal(form.field("Effective from").props.error, true);
});

// ------------------------------------------------------ revenue & receivables

function revenueCard() {
  const ranges = [];
  const ui = componentHarness((runtime) => compile(source("features/reports/components/BillingMisPanel.tsx"), {
    ...runtime,
    ...mui("Box", "Card", "CardContent", "IconButton", "TextField", "Typography"),
    "@mui/icons-material/ReceiptLongOutlined": { default: "icon" },
    "@mui/icons-material/Refresh": { default: "icon" },
    "@/features/billing/api/mis": {
      getDailyRevenue: async (range) => {
        ranges.push(range);
        return {
          date_from: range.date_from ?? "2026-12-18", date_to: range.date_to ?? "2026-12-24", total_net_revenue: "0.00",
        };
      },
      getPendingInvoices: async () => ({ count: 0, total_balance_due: "0.00" }),
      getSchemeBreakdown: async () => ({ lines: [] }),
    },
    "@/features/billing/constants": { schemeLabel: (code) => code },
    "@/features/billing/lib/formatters": { formatINR: String },
    "@/features/billing/lib/money": { fromMoney: String },
  }).BillingMisPanel);
  return { ...driver(ui, {}), ranges };
}

test("the revenue card never asks for a future date", async () => {
  const card = revenueCard();
  await card.settle();
  // The facility's date comes from the server, not from this computer's clock.
  assert.equal(card.field("To").props.slotProps.htmlInput.max, "2026-12-24");
  assert.equal(card.field("From").props.slotProps.htmlInput.max, "2026-12-24");

  card.type("To", "2026-12-25");
  await card.settle();
  assert.equal(card.field("To").props.error, true);
  assert.match(card.field("To").props.helperText, /future/i);
  assert.equal(card.ranges.length, 1, "A refused date is not sent");

  card.type("To", "2026-12-23");
  await card.settle();
  assert.equal(card.field("To").props.error, false);
  assert.deepEqual(card.ranges.at(-1), { date_from: "2026-12-18", date_to: "2026-12-23" });
  assert.equal(card.field("To").props.slotProps.htmlInput.max, "2026-12-24", "Today does not move with the filter");
});

test("a year that is still being typed is not a date range", async () => {
  const card = revenueCard();
  await card.settle();
  for (const partial of ["0002-12-01", "0020-12-01", "0202-12-01"]) {
    card.type("From", partial);
    await card.settle();
  }
  assert.equal(card.ranges.length, 1);
  card.type("From", "2026-12-01");
  await card.settle();
  assert.equal(card.ranges.length, 2);
});

// --------------------------------------------------------- departments & rooms

const DEPARTMENTS = [
  { id: "d1", name: "Cardiology", name_hi: "हृदय रोग", code: "CARD", is_active: true },
  { id: "d2", name: "Radiology", name_hi: null, code: "RAD", is_active: true },
  { id: "d3", name: "Old wing", name_hi: null, code: "OLD", is_active: false },
];
const ROOMS = [
  { id: "r1", department_id: "d1", room_number: "101", is_active: true },
  { id: "r2", department_id: "d1", room_number: "102", is_active: false },
  { id: "r3", department_id: "d2", room_number: "X-ray 1", is_active: true },
];

function departmentsPage({ departments = DEPARTMENTS, rooms = ROOMS } = {}) {
  const calls = [];
  const api = {
    listDepartments: async () => ({ items: departments, total: departments.length }),
    listRooms: async () => ({ items: rooms, total: rooms.length }),
    updateDepartment: async (id, change) => ({ ...departments.find((item) => item.id === id), ...change }),
    updateRoom: async (id, change) => ({ ...rooms.find((item) => item.id === id), ...change }),
    createDepartment: async (...args) => {
      calls.push(["department", ...args]);
      return { id: "d9", name: args[0], code: args[1], name_hi: args[2], is_active: true };
    },
    createRoom: async (...args) => {
      calls.push(["room", ...args]);
      return { id: "r9", department_id: args[0], room_number: args[1], is_active: true };
    },
  };
  const Pass = ({ title, actions, children }) => ({ type: "section", props: { children: [title, actions, children] } });
  const ui = componentHarness((runtime) => {
    const form = (name) => compile(source(`features/admin/components/${name}.tsx`), {
      ...runtime,
      ...mui("Alert", "Button", "Checkbox", "FormControlLabel", "FormHelperText", "MenuItem", "Stack", "TextField", "Typography"),
      "@/components/ui/Modal": { Modal },
      "@/lib/api": { ApiError },
      "../api/departments": api,
    });
    return compile(source("app/admin/departments/page.tsx"), {
      ...runtime,
      ...mui("Tab", "Tabs"),
      "lucide-react": { X: "icon" },
      "@/components/common/PageHeader": { PageHeader: Pass },
      "@/components/common/PageShell": { PageShell: Pass },
      "@/components/common/RefreshButton": { RefreshButton: "refresh" },
      "@/features/admin/api/departments": api,
      "@/features/admin/components/DepartmentFormModal": form("DepartmentFormModal"),
      "@/features/admin/components/RoomFormModal": form("RoomFormModal"),
      "@/lib/api": { ApiError },
      "@/lib/dates": compile(source("lib/dates.ts"), {}),
    }).default;
  });
  const page = driver(ui, {});
  return {
    ...page,
    calls,
    rows: () => page.all().filter((node) => node.type === "tbody").flatMap((body) => body.props.children.flat())
      .map((row) => content(row).replace(/\s+/g, " ").trim()),
    filter: (type, value) => page.all().find((node) => node.type === type).props.onChange({ target: { value } }),
    tab: (value) => page.all().find((node) => node.type === "Tabs").props.onChange({}, value),
    dialog: () => page.all().find((node) => node.type === "dialog"),
    submit: () => page.all().find((node) => node.type === "form").props.onSubmit({ preventDefault() {} }),
  };
}

test("departments list their rooms, and the count opens those rooms", async () => {
  const page = departmentsPage();
  await page.settle();
  assert.equal(page.rows().length, 3);
  assert.match(page.rows()[0], /Cardiology.*CARD.*2 rooms.*Active/);
  assert.match(page.rows()[1], /1 room\b/);
  assert.match(page.rows()[2], /0 rooms.*Inactive/);
  assert.equal(page.button("0 rooms"), undefined, "There is nothing to open");

  // A search left on the rooms tab must not hide the rooms just asked for.
  page.tab("rooms");
  page.filter("input", "x-ray");
  assert.equal(page.rows().length, 1);
  page.tab("departments");
  page.press("2 rooms");
  assert.deepEqual(page.rows().map((row) => row.slice(0, 3)), ["101", "102"]);
  page.press("Cardiology: Show rooms in all departments");
  assert.equal(page.rows().length, 3);
});

test("each tab searches and filters its own rows", async () => {
  const page = departmentsPage();
  await page.settle();
  page.filter("select", "inactive");
  assert.deepEqual(page.rows().map((row) => row.slice(0, 8)), ["Old wing"]);
  page.filter("input", "card");
  assert.deepEqual(page.rows(), []);
  assert.match(page.text(), /No departments match/i);
  page.tab("rooms");
  assert.equal(page.rows().length, 3, "The department filters do not carry over");
  page.filter("input", "card");
  assert.equal(page.rows().length, 2, "Rooms are found by their department too");
});

test("an active department offers a room with itself already chosen", async () => {
  const page = departmentsPage();
  await page.settle();
  assert.equal(page.button("Add room to Old wing"), undefined, "An inactive department takes no new rooms");
  page.press("Add room to Radiology");
  assert.equal(page.field("Department").props.value, "d2");
  page.type("Room number / name", "CT 1");
  await page.submit();
  await flush();
  assert.deepEqual(page.calls, [["room", "d2", "CT 1"]]);
  assert.equal(page.dialog(), undefined);
  assert.match(page.rows()[1], /2 rooms/);

  page.press("Create room");
  assert.equal(page.field("Department").props.value, "", "The page button lets the user choose");
  assert.equal(page.field("Room number / name").props.value, "", "The last room is not left in the form");
});

test("the department form checks its fields before anything is sent", async () => {
  const page = departmentsPage();
  await page.settle();
  page.press("Create department");
  await page.submit();
  const [name, code] = ["Name", "Code"];
  assert.deepEqual([page.field(name).props.error, page.field(code).props.error], [true, true]);
  page.type(name, "Neurology");
  assert.deepEqual([page.field(name).props.error, page.field(code).props.error], [false, true]);
  assert.deepEqual(page.calls, []);
  page.type(code, "neuro");
  await page.submit();
  await flush();
  assert.deepEqual(page.calls, [["department", "Neurology", "NEURO", null, true]]);
  assert.equal(page.rows().length, 4);

  page.press("Create department");
  page.type(name, "Main pharmacy");
  page.type(code, "PHARM");
  const booking = page.all().find((node) => node.type === "FormControlLabel").props.control;
  booking.props.onChange({ target: { checked: false } });
  await page.submit();
  await flush();
  assert.equal(page.calls[1].at(-1), false, "a pharmacy is not offered for appointments");
});

test("a hospital with no departments is told so, and a failed load is not that", async () => {
  const empty = departmentsPage({ departments: [], rooms: [] });
  await empty.settle();
  assert.match(empty.text(), /No departments configured/);
  assert.equal(empty.button("Create room").props.disabled, true);

  const failed = departmentsPage({ rooms: null });
  await failed.settle();
  assert.ok(failed.all().some((node) => node.props?.role === "alert"));
  assert.doesNotMatch(failed.text(), /No departments/i);
});

test("every room is loaded, not only the first hundred", async () => {
  const pages = [];
  const { listRooms } = compile(source("features/admin/api/departments.ts"), {
    "@/lib/api": {
      api: async (path) => {
        pages.push(path);
        const page = Number(/page=(\d+)/.exec(path)[1]);
        return { items: Array.from({ length: page < 3 ? 100 : 5 }, (_, i) => ({ id: `${page}-${i}` })), total: 205 };
      },
    },
  });
  const response = await listRooms();
  assert.equal(new Set(response.items.map((room) => room.id)).size, 205);
  assert.equal(pages.length, 3);
});
