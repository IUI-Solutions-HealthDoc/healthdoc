import assert from "node:assert/strict";
import test from "node:test";

import { compile, componentHarness, content, nodes } from "./helpers/component-harness.mjs";

const options = [{ label: "Ward A", value: "a" }, { label: "Ward B", value: "b" }];

function choices(props) {
  const harness = componentHarness((react) => compile(
    new URL("../src/components/forms/SelectField/SelectField.tsx", import.meta.url), { ...react }).default);
  const tree = harness.render({ label: "Ward", options, registration: { name: "ward_id" }, ...props });
  return nodes(tree).filter((n) => n.type === "option").map((n) => [n.props.value, content(n)]);
}

test("a field that starts empty shows an empty choice, not its first option", () => {
  assert.deepEqual(choices({ placeholder: "Select a ward" }), [["", "Select a ward"], ["a", "Ward A"], ["b", "Ward B"]]);
  assert.deepEqual(choices({}), [["a", "Ward A"], ["b", "Ward B"]]);
});
