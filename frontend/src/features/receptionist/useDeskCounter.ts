"use client";

import { useCallback, useSyncExternalStore } from "react";

import { useCurrentUser } from "@/features/session/useCurrentUser";

const STORAGE_KEY = "healthdoc_desk_counter";
const CHANGED = "healthdoc:desk-counter";

function subscribe(listener: () => void) {
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", listener);
  };
}

/**
 * The counter this desk works at, remembered on this computer.
 *
 * The admin lists a hospital's counters. Most hospitals have one desk and an
 * empty list, and then nothing asks for or shows a counter. With a list the
 * counter is null until somebody chooses it: a guessed "Counter 1" would be
 * saved on every visit as if it were known.
 */
export function useDeskCounter(): {
  counters: string[];
  counter: string | null;
  setCounter: (counter: string) => void;
} {
  const { user } = useCurrentUser();
  const stored = useSyncExternalStore(subscribe, () => localStorage.getItem(STORAGE_KEY), () => null);
  const counters = user?.facility.reception_counters ?? [];
  const setCounter = useCallback((counter: string) => {
    if (counter) localStorage.setItem(STORAGE_KEY, counter);
    else localStorage.removeItem(STORAGE_KEY);
    window.dispatchEvent(new Event(CHANGED));
  }, []);
  return { counters, counter: stored && counters.includes(stored) ? stored : null, setCounter };
}
