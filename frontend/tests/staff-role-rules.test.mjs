import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import { translate } from "./helpers/i18n-stub.mjs";

const source = (path) => new URL(`../src/features/admin/${path}`, import.meta.url);
const policy = compile(source("role-policy.ts"), {});
const constants = compile(source("constants.ts"), { "@/lib/i18n": { translate } });
const validation = compile(source("validation.ts"), {
  "@/lib/i18n": { translate }, "./constants": constants, "./role-policy": policy,
});
const designations = compile(source("designations.ts"), {});
const ROLES = validation.FACILITY_STAFF_ROLES;

const newUser = (roles, departmentId = "") => validation.validateCreateUser({
  username: "valid.user", fullName: "Valid User", email: "", mobile: "",
  temporaryPassword: "temporary-1", roles, departmentId,
});
const newRequest = (roles, departmentId = "") => validation.validateAccountRequest({
  username: "valid.user", fullName: "Valid User", email: "", mobile: "",
  justification: "Cover for the medical ward.", roles, departmentId,
});

test("both forms refuse a conflicting pair and let working pairs through", () => {
  for (const check of [newUser, newRequest]) {
    for (const pair of [["auditor", "admin"], ["admin", "supervisor"], ["supervisor", "hod"], ["admin", "doctor"], ROLES]) {
      assert.ok(check(pair, "d1").roles, pair.join("+"));
      assert.ok(check([...pair].reverse(), "d1").roles, "The order they were picked in does not matter");
    }
    for (const pair of [["hod", "doctor"], ["receptionist", "billing"], ["pharmacist", "billing"], ["nurse", "emergency"], ["lab_tech", "radiology_tech"]]) {
      assert.deepEqual(check(pair, "d1"), {}, pair.join("+"));
    }
  }
  assert.equal(newUser(["admin", "supervisor"]).roles, "Admin cannot be combined with Supervisor.");
});

test("an HOD needs a department and facility-wide roles do not", () => {
  for (const check of [newUser, newRequest]) {
    assert.ok(check(["hod"]).departmentId);
    assert.deepEqual(check(["hod"], "d1"), {});
    for (const role of ["admin", "supervisor", "auditor"]) assert.deepEqual(check([role]), {});
  }
});

function picker(initial = [], loadDepartments = async () => ({ items: [
  { id: "d1", name: "Cardiology", code: "CARD", is_active: true },
  { id: "d2", name: "Old wing", code: "OLD", is_active: false },
] })) {
  const mui = Object.fromEntries(["Autocomplete", "Box", "MenuItem", "Stack", "TextField", "Typography"]
    .map((name) => [`@mui/material/${name}`, { default: name }]));
  const ui = componentHarness((runtime) => compile(source("components/StaffRolePicker.tsx"), {
    ...runtime, ...mui,
    "@/styles/theme": { meridian: {} },
    "../api/departments": { listDepartments: loadDepartments },
    "../constants": constants, "../designations": designations, "../role-policy": policy, "../validation": validation,
  }).StaffRolePicker);
  const props = {
    roles: initial, departmentId: "", designation: "", errors: {},
    onRolesChange: (roles) => { props.roles = roles; },
    onDepartmentChange: (id) => { props.departmentId = id; },
    onDesignationChange: (title) => { props.designation = title; },
  };
  const all = () => nodes(ui.render(props));
  const boxes = () => all().filter((node) => node.type === "Autocomplete").map((node) => node.props);
  const roleBox = () => boxes().find((box) => box.multiple);
  const option = (role) => content(roleBox().renderOption({ key: role }, role));
  return {
    props, all,
    /** Pick a role from the dropdown, or take it off again. */
    toggle(role) {
      const chosen = props.roles;
      roleBox().onChange({}, chosen.includes(role) ? chosen.filter((item) => item !== role) : [...chosen, role]);
    },
    text: () => content(ui.render(props)),
    available: () => ROLES.filter((role) => !roleBox().getOptionDisabled(role)),
    option,
    titles: () => boxes().find((box) => !box.multiple),
    department: () => all().find((node) => node.type === "TextField"),
    async settle() { ui.render(props); ui.effects(); await flush(); },
  };
}

test("choosing a role greys out what it cannot be combined with, and says why", () => {
  const form = picker();
  assert.deepEqual(form.available(), [...ROLES]);

  form.toggle("auditor");
  assert.deepEqual(form.available(), ["auditor"], "The chosen role itself can still be taken off");
  assert.match(form.text(), /Auditor is read-only/);
  assert.match(form.option("nurse"), /Auditor is read-only/);

  form.toggle("auditor");
  form.toggle("admin");
  assert.deepEqual(form.available(), ["receptionist", "billing", "admin"]);
  assert.match(form.option("doctor"), /Doctor cannot be combined with Admin\./);
  assert.doesNotMatch(form.option("billing"), /cannot be combined/);

  form.toggle("admin");
  form.toggle("hod");
  form.toggle("doctor");
  assert.deepEqual(form.props.roles, ["hod", "doctor"]);
  assert.ok(!form.available().includes("supervisor"));
});

test("no sequence of clicks reaches a combination that the check refuses", () => {
  const reached = new Set();
  const visit = (chosen) => {
    const key = [...chosen].sort().join();
    if (reached.has(key)) return;
    reached.add(key);
    if (chosen.length) assert.equal(newUser(chosen, "d1").roles, undefined, key);
    for (const role of ROLES) {
      if (!chosen.includes(role) && policy.blockedBy(role, chosen).length === 0) visit([...chosen, role]);
    }
  };
  visit([]);
  assert.ok(reached.has("auditor"));
  assert.ok(reached.has("doctor,hod"));
});

test("the department becomes required for an HOD and lists active departments only", async () => {
  const form = picker(["nurse"]);
  await form.settle();
  assert.equal(form.department().props.required, false);
  form.toggle("hod");
  assert.equal(form.department().props.required, true);
  assert.match(form.text(), /Cardiology \(CARD\)/);
  assert.doesNotMatch(form.text(), /Old wing/);
});

test("departments that could not be loaded are not shown as none", async () => {
  const form = picker(["hod"], async () => { throw new Error("offline"); });
  await form.settle();
  assert.equal(form.department().props.error, true);
  assert.match(form.department().props.helperText, /could not be loaded/);
});

test("the designation list follows the roles, and any other title can be typed", () => {
  const form = picker(["pharmacist"]);
  assert.ok(form.titles().options.includes("Chief Pharmacist"));
  assert.ok(!form.titles().options.includes("Staff Nurse"));
  form.toggle("pharmacist");
  form.toggle("nurse");
  assert.ok(form.titles().options.includes("Staff Nurse"));
  assert.ok(!form.titles().options.includes("Chief Pharmacist"));

  assert.equal(form.titles().freeSolo, true);
  form.titles().onInputChange({}, "Matron");
  assert.equal(form.props.designation, "Matron");
});
