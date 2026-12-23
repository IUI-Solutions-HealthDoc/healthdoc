export type ToastSeverity = "success" | "error" | "info" | "warning";

export interface ToastItem {
  id: string;
  message: string;
  description?: string;
  severity: ToastSeverity;
  /** ms before auto-dismiss. Omit/0 for "loading" toasts that need a manual dismiss(). */
  duration?: number;
}

type Listener = (toasts: ToastItem[]) => void;

const MAX_TOASTS = 3;

let toasts: ToastItem[] = [];
const listeners = new Set<Listener>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function emit() {
  listeners.forEach((l) => l(toasts));
}

function clearTimer(id: string) {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

function scheduleDismiss(id: string, duration?: number) {
  clearTimer(id);
  if (duration !== 0) {
    timers.set(
      id,
      setTimeout(() => {
        dismiss(id);
      }, duration ?? 4000),
    );
  }
}

function push(item: Omit<ToastItem, "id">): string {
  // Deduplicate identical active toasts so rapid retries or repeated clicks
  // refresh the existing banner instead of stacking duplicates across the viewport.
  const existing = toasts.find(
    (t) =>
      t.severity === item.severity &&
      t.message === item.message &&
      (t.description ?? "") === (item.description ?? ""),
  );
  if (existing) {
    scheduleDismiss(existing.id, item.duration);
    return existing.id;
  }

  const id = crypto.randomUUID();
  const next = [...toasts, { ...item, id }];
  if (next.length > MAX_TOASTS) {
    const evicted = next.slice(0, next.length - MAX_TOASTS);
    evicted.forEach((t) => clearTimer(t.id));
    toasts = next.slice(next.length - MAX_TOASTS);
  } else {
    toasts = next;
  }
  emit();
  scheduleDismiss(id, item.duration);
  return id;
}

export function dismiss(id?: string) {
  if (id) {
    clearTimer(id);
    toasts = toasts.filter((t) => t.id !== id);
  } else {
    timers.forEach((timer) => clearTimeout(timer));
    timers.clear();
    toasts = [];
  }
  emit();
}

export function subscribe(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSnapshot() {
  return toasts;
}

/**
 * Usage anywhere in the app (Toaster is mounted once in
 * components/providers.tsx — no per-page setup needed):
 *
 *   import { toast } from "@/components/ui/toast";
 *   toast.success("Prescription sent to pharmacy");
 *   toast.error("Failed to save vitals");
 *   toast.warning("Medicine out of stock");
 *   const id = toast.loading("Saving...");
 *   toast.dismiss(id);
 */
export const toast = {
  success: (message: string, description?: string) =>
    push({ message, description, severity: "success" }),
  error: (message: string, description?: string) =>
    push({ message, description, severity: "error" }),
  info: (message: string, description?: string) =>
    push({ message, description, severity: "info" }),
  warning: (message: string, description?: string) =>
    push({ message, description, severity: "warning" }),
  loading: (message: string) => push({ message, severity: "info", duration: 0 }),
  dismiss,
};
