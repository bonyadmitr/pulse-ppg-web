// Messages between the page and the worker that owns everything talking to the core (design §4.3).

import type { CoreUpdate, DebugSnapshot, SessionResult } from "../core/codes";
import type { Recording, SessionConfig } from "../session/recording";

export type StopReason = "user" | "hidden";

/** Between measurements (D23): torch on until the finger leaves, or torch off until the lens is covered. */
export type WatchMode = "arming" | "dormant";

export type ToWorker =
  | { type: "camera"; track: MediaStreamTrack; config: SessionConfig; meta: Record<string, unknown> }
  | { type: "replay"; name: string; text: string; speed: number }
  | { type: "start-now" }
  | { type: "stop"; reason: StopReason };

export type LogKind = "state" | "hint" | "command" | "event" | "platform" | "error";

export interface LogEntry {
  /** Seconds since the first frame (null before it). */
  t: number | null;
  kind: LogKind;
  text: string;
}

export interface Stats {
  frames: number;
  fps: number;
  dropped: number;
  featuresMs: { mean: number; max: number };
  coreMs: { mean: number; max: number };
}

export type FromWorker =
  | { type: "ready"; version: string }
  | { type: "fatal"; message: string }
  | { type: "started"; source: "camera" | "replay"; name: string }
  | { type: "tick"; elapsed: number; waves: number[]; beats: number; update: CoreUpdate }
  | { type: "grid"; grid: number[] }
  | { type: "debug"; snapshot: DebugSnapshot; stats: Stats }
  | { type: "log"; entry: LogEntry }
  | { type: "done"; result: SessionResult | null; recording: Recording }
  | { type: "watch"; mode: WatchMode }
  /** The running measurement was reset (finger gone > 2 s); its `done` follows, then a new session starts. */
  | { type: "restart" }
  | { type: "camera-end"; reason: string }
  | { type: "error"; message: string };
