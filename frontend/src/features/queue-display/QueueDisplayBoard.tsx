"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { HealthDocBrand } from "@/components/common/HealthDocBrand";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { useQueueStream } from "./useQueueStream";
import type { NowServing, StreamStatus, WaitingQueueSummary } from "./types";
import { usePageTitle } from "@/lib/use-page-title";

const STATUS_KEYS: Record<StreamStatus, MessageKey> = {
  connecting: "queueDisplay.status.connecting",
  live: "queueDisplay.status.live",
  reconnecting: "queueDisplay.status.reconnecting",
};

const STATUS_COLOUR: Record<StreamStatus, string> = {
  connecting: "#94a3b8",
  live: "#22c55e",
  reconnecting: "#f59e0b",
};

function playChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.46);
  } catch {
    // Autoplay may be muted on an unattended browser until interacted with.
  }
}

/** The tokens after the one being served, so patients can see how close they are. */
function NextTokens({ waiting }: { waiting: WaitingQueueSummary }) {
  const { t } = useLocale();
  return (
    <div
      style={{
        marginTop: "0.75rem",
        paddingTop: "0.75rem",
        borderTop: "1px solid rgba(255,255,255,0.12)",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.5rem",
      }}
    >
      <span style={{ fontSize: "0.9rem", color: "rgba(255,255,255,0.72)" }}>
        {t("queueDisplay.nextTokens", { count: waiting.waiting_count })}
      </span>
      {waiting.next_tokens.map((token) => (
        <span
          key={token}
          style={{
            padding: "0.2rem 0.65rem",
            borderRadius: 999,
            background: "rgba(255,255,255,0.12)",
            fontSize: "0.95rem",
            fontWeight: 600,
            fontVariantNumeric: "tabular-nums",
            color: "#f8fafc",
          }}
        >
          {token}
        </span>
      ))}
    </div>
  );
}

/** The hospital's own time, whatever the screen's computer is set to. */
function WallClock({ timeZone }: { timeZone: string }) {
  const { locale } = useLocale();
  // Filled in after the page loads: the server's minute is not the screen's.
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!now) return null;
  const language = locale === "hi" ? "hi-IN" : "en-IN";
  return (
    <time dateTime={now.toISOString()} style={{ display: "block", textAlign: "right" }}>
      <span style={{ display: "block", fontSize: "clamp(1.5rem, 3vw, 3rem)", fontWeight: 700, lineHeight: 1.1, fontVariantNumeric: "tabular-nums" }}>
        {new Intl.DateTimeFormat(language, { hour: "numeric", minute: "2-digit", hour12: true, timeZone }).format(now)}
      </span>
      <span style={{ display: "block", fontSize: "clamp(0.9rem, 1.2vw, 1.25rem)", color: "rgba(255,255,255,0.72)" }}>
        {new Intl.DateTimeFormat(language, { weekday: "long", day: "numeric", month: "long", timeZone }).format(now)}
      </span>
    </time>
  );
}

function CounterCard({
  entry,
  waiting,
}: {
  entry: NowServing;
  waiting?: WaitingQueueSummary;
}) {
  const { t } = useLocale();
  usePageTitle(t("queueDisplay.nowServing"));
  const roomNumber = entry.room_number?.trim() || "";
  return (
    <div
      style={{
        borderRadius: 24,
        padding: "2.25rem 2rem",
        background: "rgba(255,255,255,0.06)",
        border: "1px solid rgba(255,255,255,0.14)",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        minWidth: 0,
        containerType: "inline-size",
      }}
    >
      {roomNumber ? (
        <p
          style={{
            margin: 0,
            fontSize: "clamp(1rem, 1.5vw, 1.4rem)",
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "rgba(255,255,255,0.66)",
          }}
        >
          {t("queueDisplay.room", { number: roomNumber })}
        </p>
      ) : null}

      <p
        style={{
          margin: 0,
          fontSize: "clamp(2.25rem, 14cqi, 6.5rem)",
          fontWeight: 800,
          lineHeight: 1.05,
          letterSpacing: "-0.02em",
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          color: "#ffffff",
        }}
      >
        {entry.token_display}
      </p>

      <p
        style={{
          margin: 0,
          fontSize: "clamp(1rem, 1.8vw, 1.75rem)",
          color: "rgba(255,255,255,0.88)",
        }}
      >
        {entry.doctor_name ?? t("common.doctor")}
      </p>

      {waiting && waiting.waiting_count > 0 ? <NextTokens waiting={waiting} /> : null}
    </div>
  );
}

function WaitingCounterCard({ waiting }: { waiting: WaitingQueueSummary }) {
  const { t } = useLocale();
  const roomNumber = waiting.room_number?.trim() || "";
  return (
    <div
      style={{
        borderRadius: 20,
        padding: "clamp(1.25rem, 3vw, 2.5rem)",
        background: "rgba(255,255,255,0.05)",
        border: "1px solid rgba(255,255,255,0.12)",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        minWidth: 0,
      }}
    >
      {roomNumber ? (
        <p
          style={{
            margin: 0,
            fontSize: "clamp(1rem, 1.5vw, 1.4rem)",
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "rgba(255,255,255,0.66)",
          }}
        >
          {t("queueDisplay.room", { number: roomNumber })}
        </p>
      ) : null}

      <p
        style={{
          margin: 0,
          fontSize: "clamp(1.75rem, 4vw, 3.25rem)",
          fontWeight: 700,
          lineHeight: 1.15,
          color: "rgba(248,250,252,0.85)",
        }}
      >
        {waiting.paused ? t("queueDisplay.paused") : t("queueDisplay.waitingToCall")}
      </p>

      <p
        style={{
          margin: 0,
          fontSize: "clamp(1rem, 1.8vw, 1.75rem)",
          color: "rgba(255,255,255,0.88)",
        }}
      >
        {waiting.doctor_name ?? t("common.doctor")}
      </p>

      <NextTokens waiting={waiting} />
    </div>
  );
}

export function QueueDisplayBoard({ departmentId }: { departmentId: string | null }) {
  const { localizeField, t } = useLocale();
  const {
    status,
    serving,
    waitingByQueue,
    heading,
    lastCallToken,
  } = useQueueStream(departmentId);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const prevCallRef = useRef<string | null>(null);

  useEffect(() => {
    if (lastCallToken && lastCallToken !== prevCallRef.current) {
      prevCallRef.current = lastCallToken;
      if (soundEnabled) playChime();
    }
  }, [lastCallToken, soundEnabled]);

  const waitingMap = useMemo(
    () => new Map(waitingByQueue.map((w) => [w.queue_id, w])),
    [waitingByQueue],
  );

  const counters = useMemo(
    () =>
      Object.values(serving).sort((a, b) =>
        (a.room_number ?? "").localeCompare(b.room_number ?? "", undefined, {
          numeric: true,
        }),
      ),
    [serving],
  );

  const idleWaiting = useMemo(
    () =>
      waitingByQueue
        .filter((w) => !serving[w.queue_id] && w.waiting_count > 0)
        .sort((a, b) =>
          (a.room_number ?? "").localeCompare(b.room_number ?? "", undefined, {
            numeric: true,
          }),
        ),
    [waitingByQueue, serving],
  );

  const hasAnyQueue = counters.length > 0 || idleWaiting.length > 0;

  const hospitalName = heading?.hospital_name
    ? localizeField(heading.hospital_name, heading.hospital_name_hi)
    : null;
  const departmentName = heading?.department_name
    ? localizeField(heading.department_name, heading.department_name_hi)
    : null;

  return (
    <main
      style={{
        minHeight: "100vh",
        background: "linear-gradient(160deg, #0b1220 0%, #131f38 100%)",
        color: "#f8fafc",
        padding: "clamp(1.5rem, 4vw, 4rem)",
        display: "flex",
        flexDirection: "column",
        gap: "clamp(1.5rem, 3vw, 3rem)",
      }}
    >
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "1rem", flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "clamp(1rem, 2vw, 2rem)", flexWrap: "wrap" }}>
          <HealthDocBrand
            size={64}
            preload
            showName={!hospitalName}
            subtitle={t("common.ui.hims")}
            nameClassName="text-xl sm:text-2xl text-white"
            className="text-white"
            imageClassName="bg-white"
          />
          <div>
            {hospitalName ? (
              <p style={{ margin: 0, fontSize: "clamp(1.25rem, 2.4vw, 2.5rem)", fontWeight: 700, color: "#ffffff" }}>
                {hospitalName}
              </p>
            ) : null}
            <h1 style={{ margin: "0.25rem 0 0", fontSize: "clamp(1.1rem, 1.8vw, 1.75rem)", fontWeight: 600, color: "rgba(255,255,255,0.85)" }}>
              {departmentName ? `${departmentName} · ${t("queueDisplay.nowServing")}` : t("queueDisplay.nowServing")}
            </h1>
          </div>
        </div>

        {departmentId ? (
          <div style={{ display: "flex", alignItems: "center", gap: "1rem", flexWrap: "wrap" }}>
            <button
              type="button"
              aria-pressed={soundEnabled}
              onClick={() => setSoundEnabled((prev) => !prev)}
              style={{
                background: soundEnabled ? "rgba(34,197,94,0.2)" : "rgba(255,255,255,0.08)",
                border: "1px solid rgba(255,255,255,0.2)",
                color: "#f8fafc",
                borderRadius: 999,
                padding: "0.4rem 0.9rem",
                fontSize: "0.9rem",
                cursor: "pointer",
              }}
            >
              {soundEnabled ? t("queueDisplay.chimeOn") : t("queueDisplay.chimeOff")}
            </button>
            <p
              aria-live="polite"
              style={{ margin: 0, display: "flex", alignItems: "center", gap: "0.6rem", fontSize: "clamp(0.9rem, 1.2vw, 1.25rem)", color: "rgba(255,255,255,0.7)" }}
            >
              <span
                aria-hidden
                style={{ width: 12, height: 12, borderRadius: "50%", background: STATUS_COLOUR[status], display: "inline-block" }}
              />
              {t(STATUS_KEYS[status])}
            </p>
            {heading?.timezone ? <WallClock timeZone={heading.timezone} /> : null}
          </div>
        ) : null}
      </header>

      {!departmentId ? (
        <p style={{ fontSize: "clamp(1rem, 2vw, 1.75rem)", color: "rgba(255,255,255,0.72)" }}>
          {t("queueDisplay.noDepartment")}
        </p>
      ) : !hasAnyQueue ? (
        <div style={{ display: "flex", flex: 1, flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center", gap: "1.5rem" }}>
          <p style={{ fontSize: "clamp(1.5rem, 3vw, 3rem)", fontWeight: 600, margin: 0 }}>{t("queueDisplay.pleaseWait")}</p>
          <p style={{ fontSize: "clamp(1rem, 1.8vw, 1.75rem)", margin: 0, color: "rgba(255,255,255,0.72)" }}>
            {t("queueDisplay.tokenAppearsHere")}
          </p>
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gap: "clamp(1rem, 2vw, 2rem)",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 22rem), 1fr))",
            flex: 1,
            alignContent: "start",
          }}
        >
          {counters.map((entry) => (
            <CounterCard key={entry.queue_id} entry={entry} waiting={waitingMap.get(entry.queue_id)} />
          ))}
          {idleWaiting.map((w) => (
            <WaitingCounterCard key={w.queue_id} waiting={w} />
          ))}
        </div>
      )}
    </main>
  );
}

export default QueueDisplayBoard;
