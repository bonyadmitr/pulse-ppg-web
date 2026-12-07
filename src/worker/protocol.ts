// Messages between the page and the worker that owns everything talking to the core (design §4.3).

import type { CoreUpdate, SessionResult } from "../core/codes";
import type { Recording, SessionConfig } from "../session/recording";

export type StopReason = "user" | "hidden";

export type ToWorker =
  | { type: "camera"; track: MediaStreamTrack; config: SessionConfig; meta: Record<string, unknown> }
  | { type: "note"; kind: LogKind; text: string }
  | { type: "load-core" }
  | { type: "stop"; reason: StopReason };

export type LogKind = "state" | "hint" | "command" | "event" | "platform" | "page" | "error";

export interface LogEntry {
  /** Seconds since the first frame (null before it). */
  t: number | null;
  kind: LogKind;
  text: string;
}

export type FromWorker =
  | { type: "ready"; version: string; attempt: number; ms: number }
  | { type: "core-retry"; message: string; attempt: number; ms: number }
  | { type: "started"; source: "camera"; name: string }
  | { type: "tick"; waves: number[]; beats: number; update: CoreUpdate }
  | { type: "log"; entry: LogEntry }
  | { type: "done"; result: SessionResult | null; recording: Recording }
  /** The running measurement was reset (finger gone > 2 s); its `done` follows, then a new session starts. */
  | { type: "restart" }
  | { type: "camera-end"; reason: string }
  | { type: "error"; message: string };
