"use client";

import { useState } from "react";

import { useLocale } from "@/lib/i18n";

import { addressRules } from "./abhaAddressRules";

interface Props {
  suggestions: string[];
  /** "@sbx" or "@abdm", from the server. */
  ending: string;
  busy: boolean;
  /** ABDM refused the last address, so the desk is offered NHA's two ways on. */
  refused: boolean;
  onSave: (address: string) => void;
  onKeep: () => void;
  onNew: () => void;
}

/**
 * M1 CRT_ABHA_112: pick one of ABDM's suggestions or make one up. A suggestion
 * and a typed address replace each other, so what is saved is what is on screen.
 */
export function AbhaAddressStep({ suggestions, ending, busy, refused, onSave, onKeep, onNew }: Props) {
  const { t } = useLocale();
  // One suggestion is not a choice; several must not be answered by the screen.
  const [selected, setSelected] = useState(suggestions.length === 1 ? suggestions[0] : "");
  const [typed, setTyped] = useState("");
  const rules = addressRules(typed, ending);
  const address = typed.trim() ? (rules.every((rule) => rule.met) ? typed.trim() : "") : selected;

  function startNew() {
    setSelected("");
    setTyped("");
    onNew();
  }

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm text-muted-foreground">{t("receptionist.ui.chooseAnAbhaAddress")}</legend>
      {suggestions.length === 0 ? <p className="text-sm">{t("receptionist.ui.abdmReturnedNoAddressSuggestionsStart")}</p> : null}
      {suggestions.map((suggestion) => (
        <label key={suggestion} className="flex items-center gap-2 text-sm">
          <input type="radio" name="abha-address" value={suggestion} checked={selected === suggestion}
            onChange={() => { setSelected(suggestion); setTyped(""); }} />
          <span>{suggestion}</span>
        </label>
      ))}
      <div className="grid gap-3 md:grid-cols-2">
        <label className="block space-y-1 text-sm">
          <span className="text-muted-foreground">{t("receptionist.abha.ownAddress")}</span>
          <span className="flex items-center gap-2">
            <input name="own_abha_address" value={typed} onChange={(event) => { setTyped(event.target.value); setSelected(""); }}
              autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={40} aria-describedby="abha-address-rules"
              aria-invalid={typed.trim() !== "" && !address} className="w-full rounded-md border border-border px-3 py-2" />
            <span className="text-muted-foreground">{ending}</span>
          </span>
        </label>
        <div id="abha-address-rules" className="text-sm">
          <p className="text-muted-foreground">{t("receptionist.abha.addressRules")}</p>
          <ul>
            {rules.map(({ rule, met }) => (
              // Green or red as NHA asks, and said in words for anyone who cannot tell them apart.
              <li key={rule} data-rule={rule} data-met={typed ? met : undefined} className={!typed ? "" : met ? "text-success" : "text-danger"}>
                {t(`receptionist.abha.${rule}`, { ending })}{typed ? ` (${t(met ? "receptionist.abha.ruleMet" : "receptionist.abha.ruleNotMet")})` : ""}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy || !address} onClick={() => onSave(address)} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{t("receptionist.abha.saveAbhaAddress")}</button>
        <button type="button" disabled={busy} onClick={onKeep} className="rounded-md border border-border px-3 py-2 text-sm">{t("receptionist.abha.keepAddress")}</button>
        {refused ? <button type="button" disabled={busy} onClick={startNew} className="rounded-md border border-border px-3 py-2 text-sm">{t("receptionist.abha.newAddress")}</button> : null}
      </div>
    </fieldset>
  );
}
