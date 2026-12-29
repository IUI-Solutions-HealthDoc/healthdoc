/**
 * Payload published by queue advancement / consultation start and streamed from
 * `GET /queue/display/{department_id}/stream` as Server-Sent Events.
 *
 * Strictly token-only and PII-free by construction — only token number,
 * doctor name, and room number are ever sent or displayed on the wall screen.
 */
export interface TokenCalledPayload {
  department_id: string;
  queue_id: string;
  doctor_name: string | null;
  room_number: string | null;
  token_display: string | null;
  now_serving: string | null;
  called_at?: string | null;
}

export interface WaitingQueueSummary {
  queue_id: string;
  doctor_name: string | null;
  room_number: string | null;
  waiting_count: number;
  next_tokens: string[];
  /** The head of department paused this queue; its patients keep their place. */
  paused?: boolean;
}

/** Whose screen it is, and which clock it keeps. */
export interface BoardHeading {
  hospital_name: string | null;
  hospital_name_hi: string | null;
  timezone: string | null;
  department_name: string | null;
  department_name_hi: string | null;
}

export interface QueueDisplayEvent {
  event_type: string;
  payload: TokenCalledPayload;
}

export type StreamStatus = "connecting" | "live" | "reconnecting";

/** One counter's current call, keyed by queue so several run side by side. */
export interface NowServing extends TokenCalledPayload {
  token_display: string;
  now_serving: string;
  received_at: number;
}
