import { api } from "@/lib/api";

/** Replaces the hospital's list; an empty one switches counters off. */
export function saveReceptionCounters(counters: string[]): Promise<{ counters: string[] }> {
  return api<{ counters: string[] }>("/facility/reception-counters", {
    method: "PUT",
    body: JSON.stringify({ counters }),
  });
}
