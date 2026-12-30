"use client";

import { useState } from "react";

import { useCurrentUser } from "@/features/session/useCurrentUser";
import { useLocale } from "@/lib/i18n";
import { saveReceptionCounters } from "../api/receptionCounters";

/** The hospital's list of reception counters. Empty, which is the default, means none are used. */
export function ReceptionCountersPanel() {
  const { user } = useCurrentUser();
  // The list has to be there before it can be edited: saving an empty box
  // that had not loaded yet would switch the counters off.
  return user ? <CountersForm saved={user.facility.reception_counters ?? []} /> : null;
}

function CountersForm({ saved }: { saved: string[] }) {
  const { t } = useLocale();
  const [text, setText] = useState(saved.join("\n"));
  const [current, setCurrent] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const names = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const changed = names.join("\n") !== current.join("\n");

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setMessage(null);
    try {
      const { counters } = await saveReceptionCounters(names);
      setCurrent(counters);
      setText(counters.join("\n"));
      setMessage({ ok: true, text: counters.length ? t("receptionCounters.saved") : t("receptionCounters.savedOff") });
      window.dispatchEvent(new Event("healthdoc:me-updated"));
    } catch (reason) {
      setMessage({ ok: false, text: reason instanceof Error ? reason.message : t("receptionCounters.failed") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="surface-card max-w-2xl space-y-3 p-5">
      <div>
        <h2 className="text-base font-semibold text-foreground">
          {t("receptionCounters.title")}
          <span className="ml-2 rounded-full border border-border px-2 py-0.5 text-xs font-medium text-muted-foreground">
            {current.length ? t("admin.ui.on") : t("admin.ui.off")}
          </span>
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("receptionCounters.hint")}</p>
      </div>
      <label className="block text-sm">
        <span className="font-medium text-foreground">{t("receptionCounters.field")}</span>
        <textarea
          name="reception_counters"
          rows={Math.min(10, Math.max(3, names.length + 1))}
          value={text}
          disabled={busy}
          placeholder={"Counter 1\nCounter 2\nPharmacy Billing"}
          onChange={(event) => { setText(event.target.value); setMessage(null); }}
          className="mt-1 w-full rounded-md border border-border bg-background px-3 py-2"
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={busy || !changed}
          className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {busy ? t("common.saving") : t("receptionCounters.save")}
        </button>
        {message ? (
          <p role={message.ok ? "status" : "alert"} className={`text-sm ${message.ok ? "text-foreground" : "text-danger"}`}>
            {message.text}
          </p>
        ) : null}
      </div>
    </form>
  );
}
