import { useEffect, useRef, useState } from "react";

/**
 * One request at a time, and no answer from a request the desk has moved on
 * from. The double click comes before React can disable the button, and the late
 * answer would otherwise put one patient's OTP or profile on another's screen.
 */
export function useDeskRequest() {
  const state = useRef({ active: false, generation: 0, pending: false });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const current = state.current;
    current.active = true;
    return () => {
      current.active = false;
      current.generation += 1;
      current.pending = false;
    };
  }, []);

  async function run<T>(request: () => Promise<T>, done: (result: T) => void, failed: (reason: unknown) => void) {
    const current = state.current;
    if (!current.active || current.pending) return;
    current.pending = true;
    const generation = ++current.generation;
    const live = () => current.active && current.generation === generation;
    setBusy(true);
    try {
      const result = await request();
      if (live()) done(result);
    } catch (reason) {
      if (live()) failed(reason);
    } finally {
      if (live()) {
        current.pending = false;
        setBusy(false);
      }
    }
  }

  function cancel() {
    state.current.generation += 1;
    state.current.pending = false;
    setBusy(false);
  }

  return { busy, run, cancel };
}
