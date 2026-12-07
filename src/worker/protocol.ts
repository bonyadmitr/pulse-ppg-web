// Messages between the page and the worker that owns everything talking to the core (design §4.3).

import type { CoreUpdate, DebugSnapshot, SessionResult } from "../core/codes";
import type { Recording, SessionConfig } from "../session/recording";

export type StopReason = "user" | "hidden";

export type ToWorker =
  | { type: "camera"; track: MediaStreamTrack; config: SessionConfig; meta: Record<string, unknown> }
  | { type: "replay"; name: string; text: string; speed: number }
  | { type: "accel"; g: number }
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
  | { type: "error"; message: string };
