/**
 * Plain words for every form rule that has none of its own.
 *
 * A rule without a message showed the validation library's text on the ward:
 * "Invalid GUID", "Too small: expected string to have >=5 characters" and
 * "Invalid input: expected number, received undefined" (QA 28 and 30 Dec 2026).
 * A message given with the rule itself still wins over these.
 */
interface FormIssue {
  code?: string;
  input?: unknown;
  expected?: string;
  origin?: string;
  minimum?: number | bigint;
  maximum?: number | bigint;
}

type FormMessageKey =
  | "forms.msg.fillThisIn"
  | "forms.msg.enterANumber"
  | "forms.msg.enterAWholeNumber"
  | "forms.msg.chooseOne"
  | "forms.msg.checkThisValue"
  | "forms.msg.writeAtLeast"
  | "forms.msg.writeAtMost"
  | "forms.msg.atLeast"
  | "forms.msg.atMost";

const isEmpty = (value: unknown) =>
  value === undefined || value === null || value === "" || (typeof value === "number" && Number.isNaN(value));

export function formMessage(issue: FormIssue): [FormMessageKey, Record<string, string>?] {
  if (isEmpty(issue.input)) return [issue.code === "invalid_value" ? "forms.msg.chooseOne" : "forms.msg.fillThisIn"];
  const isText = issue.origin === "string";
  switch (issue.code) {
    case "invalid_type":
      if (issue.expected === "int") return ["forms.msg.enterAWholeNumber"];
      if (issue.expected === "number") return ["forms.msg.enterANumber"];
      return ["forms.msg.checkThisValue"];
    case "invalid_value":
      return ["forms.msg.chooseOne"];
    case "too_small":
      return [isText ? "forms.msg.writeAtLeast" : "forms.msg.atLeast", { count: String(issue.minimum) }];
    case "too_big":
      return [isText ? "forms.msg.writeAtMost" : "forms.msg.atMost", { count: String(issue.maximum) }];
    default:
      return ["forms.msg.checkThisValue"];
  }
}
