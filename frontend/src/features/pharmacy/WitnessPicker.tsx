"use client";

import { useEffect, useId, useState } from "react";

import { listAdjustmentCandidates } from "@/features/inventory/api";
import type { ApproverCandidate } from "@/features/inventory/types";
import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";

/**
 * Chooses the colleague who watched a controlled drug being dispensed.
 *
 * A person is picked rather than typed because the server checks the account:
 * it must be active, at this facility, and not the dispenser.
 */
export function WitnessPicker({
  value,
  onChange,
}: {
  value: ApproverCandidate | null;
  onChange: (witness: ApproverCandidate | null) => void;
}) {
  const { t } = useLocale();
  const inputId = useId();
  const [term, setTerm] = useState("");
  // Results carry the search they answer, so an older one never shows under a newer term.
  const [found, setFound] = useState<{ term: string; people: ApproverCandidate[]; error: string | null }>({
    term: "",
    people: [],
    error: null,
  });
  const query = term.trim();

  useEffect(() => {
    if (query.length < 2) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      listAdjustmentCandidates(query, { witness: true })
        .then((people) => {
          if (!cancelled) setFound({ term: query, people, error: null });
        })
        .catch((reason: unknown) => {
          // A refused lookup must not look like "no such colleague".
          if (!cancelled) {
            setFound({
              term: query,
              people: [],
              error: reason instanceof ApiError ? reason.message : t("inventory.err.searchStaff"),
            });
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, t]);

  if (value) {
    return (
      <p className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          {t("pharmacy.dispense.controlledWitnessChosen", { name: value.full_name })}
          {value.designation ? ` · ${value.designation}` : ""}
        </span>
        <button type="button" className="underline" onClick={() => onChange(null)}>
          {t("pharmacy.dispense.controlledWitnessChange")}
        </button>
      </p>
    );
  }

  const answered = query.length >= 2 && found.term === query;
  return (
    <div className="max-w-md space-y-1 text-sm">
      <label htmlFor={inputId} className="block text-xs text-muted-foreground">
        {t("pharmacy.dispense.controlledWitnessLabel")}
      </label>
      <input
        id={inputId}
        type="search"
        autoComplete="off"
        value={term}
        onChange={(event) => setTerm(event.target.value)}
        placeholder={t("pharmacy.dispense.controlledWitnessPlaceholder")}
        className="w-full rounded-md border border-border bg-white px-3 py-1.5"
      />
      {answered && found.error ? (
        <p role="alert" className="text-danger">{found.error}</p>
      ) : null}
      {answered && !found.error && found.people.length === 0 ? (
        <p role="status" className="text-muted-foreground">
          {t("pharmacy.dispense.controlledWitnessNone")}
        </p>
      ) : null}
      {answered && found.people.length > 0 ? (
        <ul className="divide-y divide-border rounded-md border border-border bg-white">
          {found.people.map((person) => (
            <li key={person.id}>
              <button
                type="button"
                className="w-full px-3 py-2 text-left hover:bg-muted"
                onClick={() => {
                  onChange(person);
                  setTerm("");
                }}
              >
                {person.full_name}
                {person.designation ? (
                  <span className="text-muted-foreground"> · {person.designation}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
