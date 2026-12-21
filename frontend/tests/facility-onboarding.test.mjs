import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import { en } from "../src/lib/i18n/messages/en.ts";
import { hi } from "../src/lib/i18n/messages/hi.ts";

/** Superadmin facility onboarding, metadata management, status toggle, and control-room officers. */
const onboardingSource = new URL("../src/features/platform/FacilityOnboarding.tsx", import.meta.url);
const officersSource = new URL("../src/features/platform/ControlRoomOfficers.tsx", import.meta.url);

const FIRST = {
  id: "f-1",
  code: "DEV001",
  name: "First Hospital",
  name_hi: "पहला अस्पताल",
  state_code: "MH",
  district: "Pune",
  facility_type: "hospital",
  hfr_facility_id: "IN0910034387",
  ownership: "private",
  timezone: "Asia/Kolkata",
  is_active: true,
  publish_availability: false,
  publish_pharmacy_stock: false,
};
const SECOND = {
  ...FIRST,
  id: "f-2",
  code: "DEV002",
  name: "Second Hospital",
  name_hi: null,
  state_code: "BR",
  district: null,
  facility_type: null,
  hfr_facility_id: null,
  ownership: null,
};

const iconStub = () => null;
const lucideStub = new Proxy({}, { get: () => iconStub });
const modalStub = {
  Modal: ({ open, title, children, actions }) =>
    open ? { type: "div", props: { role: "dialog", "aria-label": title, children: [children, actions] } } : null,
};

class FakeApiError extends Error {
  constructor(code, payload) {
    super(typeof payload === "string" ? payload : payload?.message ?? `HTTP ${code}`);
    this.code = code;
    this.payload = payload;
  }
}

const find = (tree, predicate) => nodes(tree).find(predicate);
const byId = (tree, id) => find(tree, (n) => n.props?.id === id);
const button = (tree, text) => find(tree, (n) => n.type === "button" && content(n).trim() === text);
const submitForm = (tree, formId) =>
  find(tree, (n) => n.type === "form" && (formId ? n.props?.id === formId : true)).props.onSubmit({
    preventDefault() {},
  });
const setVal = (tree, id, value) => byId(tree, id).props.onChange({ target: { value } });

async function settle(render) {
  for (let i = 0; i < 3; i += 1) {
    render();
    await flush();
  }
  return render();
}

function addModalHarness() {
  const calls = [];
  const createdEvents = [];
  const api = {
    createPlatformFacility: async (body) => {
      calls.push(["create", body]);
      return { ...SECOND, ...body, id: "f-3" };
    },
    updatePlatformFacility: async () => SECOND,
    createPlatformFacilityAdmin: async () => ({ id: "u-1", username: "a" }),
    copyPlatformFacilitySetup: async () => ({
      departments: 0, rooms: 0, wards: 0, stock_locations: 0, tariff_rows: 0,
    }),
  };
  const h = componentHarness((runtime) =>
    compile(onboardingSource, {
      ...runtime,
      "lucide-react": lucideStub,
      "@/components/ui/Modal": modalStub,
      "@/lib/api": { ApiError: FakeApiError, getUserFacingError: (r, fb) => (r instanceof Error ? r.message : fb) },
      "./api": api,
    }).AddFacilityModal,
  );
  const render = () => {
    const tree = h.render({
      open: true,
      onClose: () => {},
      onCreated: (created, notice) => createdEvents.push({ created, notice }),
    });
    h.effects();
    return tree;
  };
  return { calls, createdEvents, render };
}

function manageModalHarness(facility = SECOND, facilities = [FIRST, SECOND]) {
  const calls = [];
  let changed = 0;
  let current = { ...facility };
  const api = {
    createPlatformFacility: async () => current,
    updatePlatformFacility: async (id, body) => {
      calls.push(["update", id, body]);
      current = { ...current, ...body };
      return current;
    },
    createPlatformFacilityAdmin: async (id, body) => {
      calls.push(["admin", id, body]);
      return { id: "u-1", username: body.username };
    },
    copyPlatformFacilitySetup: async (id, from) => {
      calls.push(["copy", id, from]);
      return { departments: 42, rooms: 3, wards: 1, stock_locations: 2, tariff_rows: 23 };
    },
  };
  const h = componentHarness((runtime) =>
    compile(onboardingSource, {
      ...runtime,
      "lucide-react": lucideStub,
      "@/components/ui/Modal": modalStub,
      "@/lib/api": { ApiError: FakeApiError, getUserFacingError: (r, fb) => (r instanceof Error ? r.message : fb) },
      "./api": api,
    }).ManageFacilityModal,
  );
  const render = () => {
    const tree = h.render({
      facility: current,
      facilities,
      onClose: () => {},
      onChanged: () => {
        changed += 1;
      },
    });
    h.effects();
    return tree;
  };
  return { calls, render, changed: () => changed };
}

function officersHarness({ onCreateMonitor } = {}) {
  const calls = [];
  const api = {
    listMonitorScopes: async () => [],
    createMonitor: async (body) => {
      calls.push(["createMonitor", body]);
      if (onCreateMonitor) return onCreateMonitor(body);
      return { id: "s-1", keycloak_sub: "kc-1", username: body.username, state_code: body.state_code, district: body.district };
    },
    addMonitorScope: async (sub, body) => {
      calls.push(["addScope", sub, body]);
      return { id: "s-2", keycloak_sub: sub, username: "cmo.pb", ...body };
    },
    removeMonitorScope: async (id) => {
      calls.push(["removeScope", id]);
    },
  };
  const h = componentHarness((runtime) =>
    compile(officersSource, {
      ...runtime,
      react: { ...runtime.react, useMemo: (fn) => fn() },
      "lucide-react": lucideStub,
      "@/components/ui/Modal": modalStub,
      "@/lib/api": { ApiError: FakeApiError, getUserFacingError: (r, fb) => (r instanceof Error ? r.message : fb) },
      "./api": api,
    }).ControlRoomOfficers,
  );
  const render = () => {
    const tree = h.render({
      facilities: [FIRST, SECOND],
      createOpen: true,
      onOpenCreate: () => {},
      onCloseCreate: () => {},
    });
    h.effects();
    return tree;
  };
  return { calls, render };
}

test("login badges have no emojis in English or Hindi translations", () => {
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const key of ["auth.ui.keycloakSignIn", "auth.ui.roleBasedAccess", "auth.ui.consentControls"]) {
    assert.equal(emoji.test(en[key]), false, `en[${key}] must not contain emojis`);
    assert.equal(emoji.test(hi[key]), false, `hi[${key}] must not contain emojis`);
  }
});

test("AddFacilityModal validates per-field and creates with district, name_hi, facility_type and ownership", async () => {
  const d = addModalHarness();
  let tree = d.render();
  submitForm(tree, "add-facility-form");
  tree = await settle(d.render);
  assert.equal(d.calls.length, 0);
  assert.equal(byId(tree, "create-facility-code").props["aria-invalid"], true);
  assert.equal(byId(tree, "create-facility-name").props["aria-invalid"], true);
  assert.equal(byId(tree, "create-facility-state").props["aria-invalid"], true);

  setVal(tree, "create-facility-code", "DEV002");
  setVal(tree, "create-facility-name", "Second Hospital");
  setVal(tree, "create-facility-name-hi", "दूसरा अस्पताल");
  setVal(tree, "create-facility-state", "br");
  setVal(tree, "create-facility-district", "Patna");
  setVal(tree, "create-facility-type", "hospital");
  setVal(tree, "create-facility-ownership", "government");
  setVal(tree, "create-facility-hfr", "2710009999");
  tree = await settle(d.render);
  submitForm(tree, "add-facility-form");
  tree = await settle(d.render);
  assert.equal(d.calls.length, 0, "malformed HFR id is refused before submit");
  assert.equal(byId(tree, "create-facility-hfr").props["aria-invalid"], true);

  setVal(tree, "create-facility-hfr", "IN2710009999");
  tree = await settle(d.render);
  submitForm(tree, "add-facility-form");
  tree = await settle(d.render);
  assert.deepEqual(d.calls[0], [
    "create",
    {
      code: "DEV002",
      name: "Second Hospital",
      name_hi: "दूसरा अस्पताल",
      facility_type: "hospital",
      state_code: "BR",
      district: "Patna",
      ownership: "government",
      hfr_facility_id: "IN2710009999",
    },
  ]);
  assert.equal(d.createdEvents.length, 1);
  assert.match(d.createdEvents[0].notice, /Second Hospital created/);
});

test("ManageFacilityModal saves full metadata, creates admin, copies setup, and confirms deactivation", async () => {
  const d = manageModalHarness();
  let tree = await settle(d.render);

  // Edit facility details including district, ownership, facility_type, name_hi, HFR
  setVal(tree, "edit-facility-name", "Second Hospital Updated");
  setVal(tree, "edit-facility-name-hi", "दूसरा अस्पताल");
  setVal(tree, "edit-facility-district", "Gaya");
  setVal(tree, "edit-facility-type", "district_hospital");
  setVal(tree, "edit-facility-ownership", "private");
  setVal(tree, "edit-facility-hfr", "IN2710005985");
  tree = await settle(d.render);
  const forms = nodes(tree).filter((n) => n.type === "form");
  forms[0].props.onSubmit({ preventDefault() {} });
  tree = await settle(d.render);
  assert.deepEqual(d.calls[0], [
    "update",
    "f-2",
    {
      name: "Second Hospital Updated",
      name_hi: "दूसरा अस्पताल",
      facility_type: "district_hospital",
      district: "Gaya",
      ownership: "private",
      hfr_facility_id: "IN2710005985",
    },
  ]);

  // Admin form prevents browser autofill & blocks email-style username inline
  assert.equal(byId(tree, "facility-admin-username").props.autoComplete, "off");
  assert.equal(byId(tree, "facility-admin-password").props.autoComplete, "new-password");
  setVal(tree, "facility-admin-username", "dev2@example.org");
  setVal(tree, "facility-admin-fullname", "Second Admin");
  setVal(tree, "facility-admin-password", "Synthetic#Pass12");
  tree = await settle(d.render);
  assert.match(content(tree), /not an email/);
  nodes(tree).filter((n) => n.type === "form")[1].props.onSubmit({ preventDefault() {} });
  tree = await settle(d.render);
  assert.equal(d.calls.filter((c) => c[0] === "admin").length, 0);

  setVal(tree, "facility-admin-username", "dev2.admin");
  tree = await settle(d.render);
  nodes(tree).filter((n) => n.type === "form")[1].props.onSubmit({ preventDefault() {} });
  tree = await settle(d.render);
  assert.equal(d.calls.filter((c) => c[0] === "admin").length, 1);

  // Copy setup excludes self
  const sourceSelect = byId(tree, "copy-setup-source");
  assert.deepEqual(
    nodes(sourceSelect).filter((n) => n.type === "option").map((n) => n.props.value),
    ["", "f-1"],
  );
  setVal(tree, "copy-setup-source", "f-1");
  tree = await settle(d.render);
  await button(tree, "Copy setup").props.onClick();
  tree = await settle(d.render);
  assert.deepEqual(d.calls.find((c) => c[0] === "copy"), ["copy", "f-2", "f-1"]);
  assert.match(content(tree), /Copied 42 departments, 3 rooms, 1 wards, 2 stores and 23 tariff rows/);

  // Deactivate requires confirmation step
  await button(tree, "Deactivate facility").props.onClick();
  tree = await settle(d.render);
  assert.equal(d.calls.filter((c) => c[0] === "update" && "is_active" in c[2]).length, 0);
  await button(tree, "Confirm deactivate").props.onClick();
  tree = await settle(d.render);
  assert.deepEqual(
    d.calls.find((c) => c[0] === "update" && "is_active" in c[2]),
    ["update", "f-2", { is_active: false }],
  );
});

test("ControlRoomOfficers modal prevents autofill, shows per-field errors, and maps password policy 422 to password input", async () => {
  const d = officersHarness({
    onCreateMonitor: async () => {
      throw new FakeApiError(422, {
        code: "password_policy_violation",
        message: "Temporary password does not meet the password policy.",
      });
    },
  });
  let tree = await settle(d.render);

  assert.equal(byId(tree, "officer-create-username").props.autoComplete, "off");
  assert.equal(byId(tree, "officer-create-email").props.autoComplete, "off");
  assert.equal(byId(tree, "officer-create-password").props.autoComplete, "new-password");

  // Submit invalid state "PUNJAB" and invalid username -> field-level errors
  setVal(tree, "officer-create-username", "86496");
  setVal(tree, "officer-create-fullname", "Some Admin");
  setVal(tree, "officer-create-state", "PUNJAB");
  setVal(tree, "officer-create-password", "short");
  tree = await settle(d.render);
  submitForm(tree, "add-officer-form");
  tree = await settle(d.render);
  assert.equal(d.calls.length, 0);
  assert.equal(byId(tree, "officer-create-username").props["aria-invalid"], true);
  assert.equal(byId(tree, "officer-create-state").props["aria-invalid"], true);
  assert.equal(byId(tree, "officer-create-password").props["aria-invalid"], true);

  // Valid client fields, backend returns 422 password_policy_violation -> mapped onto password input
  setVal(tree, "officer-create-username", "cmo.test");
  setVal(tree, "officer-create-state", "PB");
  setVal(tree, "officer-create-password", "weakpass1");
  tree = await settle(d.render);
  submitForm(tree, "add-officer-form");
  tree = await settle(d.render);
  assert.equal(d.calls.length, 1);
  assert.equal(byId(tree, "officer-create-password").props["aria-invalid"], true);
  assert.match(content(tree), /password policy/i);
});

test("ManageFacilityModal replaces 'Create first admin' with completed status and gated recovery-admin form when has_admin=true", async () => {
  const onboarded = { ...SECOND, has_admin: true, has_setup: true };
  const d = manageModalHarness(onboarded);
  let tree = await settle(d.render);

  const initialText = content(tree);
  assert.match(initialText, /Facility Administration & Setup/);
  assert.match(initialText, /Initial admin created/);
  assert.match(initialText, /Setup copied/);
  assert.doesNotMatch(initialText, /Create first admin/);
  assert.equal(byId(tree, "facility-admin-username"), undefined);
  assert.equal(byId(tree, "copy-setup-source"), undefined);

  // Expanding recovery admin form reveals inputs with explicit recovery CTA
  await button(tree, "Add additional / recovery admin").props.onClick();
  tree = await settle(d.render);
  assert.ok(byId(tree, "facility-admin-username"));
  assert.match(content(tree), /Create recovery admin/);
});
