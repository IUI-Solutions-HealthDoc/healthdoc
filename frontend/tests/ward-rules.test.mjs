import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, nodes } from "./helpers/component-harness.mjs";

const source = new URL("../src/features/admin/components/WardRules.tsx", import.meta.url);
const none = { allowed_sex: null, min_age_years: null, max_age_years: null };

function screen(rules) {
  const saved = [];
  const refused = [];
  const ui = componentHarness((runtime) => compile(source, runtime).WardRules);
  const props = { rules, busy: false, onSave: (next) => saved.push(next), onInvalid: () => refused.push(true) };
  const find = (type) => nodes(ui.render(props)).filter((node) => node.type === type);
  return {
    saved,
    refused,
    text: () => content(ui.render(props)),
    sex: (value) => find("select")[0].props.onChange({ target: { value } }),
    age: (index, value) => find("input")[index].props.onChange({ target: { value } }),
    save: () => find("button")[0].props.onClick(),
  };
}

test("a ward without rules says that it admits anyone", () => {
  for (const rules of [none, { ...none, allowed_sex: "any" }, { ...none, min_age_years: 0 }]) {
    assert.match(screen(rules).text(), /admits any patient/);
  }
  for (const rules of [{ ...none, allowed_sex: "female" }, { ...none, max_age_years: 0 }, { ...none, min_age_years: 12 }]) {
    assert.doesNotMatch(screen(rules).text(), /admits any patient/);
  }
});

test("saved rules carry blank as no limit and keep an age of zero", () => {
  const ui = screen(none);
  ui.sex("female");
  ui.age(1, "0");
  ui.save();
  assert.deepEqual(ui.saved, [{ allowed_sex: "female", min_age_years: null, max_age_years: 0 }]);
});

test("ages that cannot be used are refused before anything is sent", () => {
  for (const [min, max] of [["40", "12"], ["-1", ""], ["", "121"], ["1.5", ""]]) {
    const ui = screen(none);
    ui.age(0, min);
    ui.age(1, max);
    ui.save();
    assert.deepEqual([ui.saved.length, ui.refused.length], [0, 1], `${min} to ${max}`);
  }
});
