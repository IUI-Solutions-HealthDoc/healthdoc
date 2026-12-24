/**
 * NHA's rules for an ABHA address the patient makes up (CRT_ABHA_112), one entry
 * per rule shown beside the field. The server applies the same rules; these only
 * tell the desk which one is unmet while the patient is still choosing.
 */
export const ADDRESS_MIN_LENGTH = 8;
/** Counts the ending: "18 characters (including @sbx or @abdm)". */
export const ADDRESS_MAX_LENGTH = 18;

export type AddressRule = "ruleMin" | "ruleMax" | "ruleCharacters" | "ruleEdges";

/** The part before "@", when the ending typed is this server's own. */
export function bareAddress(typed: string, ending: string): string {
  const value = typed.trim();
  return value.toLowerCase().endsWith(ending.toLowerCase()) ? value.slice(0, -ending.length) : value;
}

export function addressRules(typed: string, ending: string): { rule: AddressRule; met: boolean }[] {
  const name = bareAddress(typed, ending);
  const count = (mark: string) => name.split(mark).length - 1;
  return [
    { rule: "ruleMin", met: name.length >= ADDRESS_MIN_LENGTH },
    { rule: "ruleMax", met: name.length > 0 && name.length + ending.length <= ADDRESS_MAX_LENGTH },
    { rule: "ruleCharacters", met: /^[A-Za-z0-9._]+$/.test(name) && count(".") <= 1 && count("_") <= 1 },
    { rule: "ruleEdges", met: name.length > 0 && !/^[._]|[._]$/.test(name) },
  ];
}
