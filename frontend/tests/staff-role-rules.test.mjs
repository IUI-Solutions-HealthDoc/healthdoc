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
  const mui = Object.fromEntries(["Box", "Chip", "MenuItem", "Stack", "TextField", "Tooltip", "Typography"]
    .map((name) => [`@mui/material/${name}`, { default: name }]));
  const ui = componentHarness((runtime) => compile(source("components/StaffRolePicker.tsx"), {
    ...runtime, ...mui,
    "@/styles/theme": { meridian: {} },
    "../api/departments": { listDepartments: loadDepartments },
    "../constants": constants, "../role-policy": policy, "../validation": validation,
  }).StaffRolePicker);
  const props = {
    roles: initial, departmentId: "", errors: {},
    onRolesChange: (roles) => { props.roles = roles; },
    onDepartmentChange: (id) => { props.departmentId = id; },
  };
  const all = () => nodes(ui.render(props));
  const chip = (role) => all().find((node) => node.type === "Chip" && node.props.label === constants.REALM_ROLE_LABELS[role]);
  return {
    props, all, chip,
    text: () => content(ui.render(props)),
    available: () => ROLES.filter((role) => !chip(role).props.disabled),
    tooltip: (role) => all().find((node) => node.type === "Tooltip" && nodes(node.props.children).some((child) => child.props?.label === constants.REALM_ROLE_LABELS[role])).props.title,
    department: () => all().find((node) => node.type === "TextField"),
    async settle() { ui.render(props); ui.effects(); await flush(); },
  };
}

test("choosing a role greys out what it cannot be combined with, and says why", () => {
  const form = picker();
  assert.deepEqual(form.available(), [...ROLES]);

  form.chip("auditor").props.onClick();
  assert.deepEqual(form.available(), ["auditor"], "The chosen role itself can still be taken off");
  assert.match(form.text(), /Auditor is read-only/);
  assert.match(form.tooltip("nurse"), /Auditor is read-only/);

  form.chip("auditor").props.onClick();
  form.chip("admin").props.onClick();
  assert.deepEqual(form.available(), ["receptionist", "billing", "admin"]);
  assert.equal(form.tooltip("doctor"), "Doctor cannot be combined with Admin.");
  assert.equal(form.tooltip("billing"), "");

  form.chip("admin").props.onClick();
  form.chip("hod").props.onClick();
  form.chip("doctor").props.onClick();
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
  form.chip("hod").props.onClick();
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
