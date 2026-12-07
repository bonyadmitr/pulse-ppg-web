// Session recording (design §6.1): the input the core received (frames and events in delivery order, every event
// with `before_frame`), every CoreUpdate, the result. `core/ppg-replay` reads the same file and must reach the same
// decisions; the frame values stored here are exactly the ones pushed into the core.

import type { EventName, SessionResult } from "../core/codes";
import { CELLS } from "../platform/features";

export const RECORDING_FORMAT = "pulse-ppg-recording";
export const RECORDING_VERSION = 2;

export interface SessionConfig {
  model_id: string;
  mode: "ios" | "android" | "web_locked" | "web_floating";
  wb_locked: boolean;
  linear_rgb: boolean;
}

/** One frame as ppg-replay reads it; null = NaN (unknown). */
export interface FrameRecord {
  t_s: number;
  cell_rgb: number[][];
  cell_clip: (number | null)[][];
  dropped_since_prev: number;
  accel_hp_g: number | null;
  torch_level: number | null;
  lens_id: number;
}

export interface EventRecord {
  before_frame: number;
  t_s: number;
  type: EventName;
  value: number;
}

/** CoreUpdate in the golden shape ppg-replay compares (names, command type only; NaN = null). */
export interface UpdateRecord {
  t_s: number;
  state: string;
  clean_s: number | null;
  live_bpm: number;
  quality: string;
  hint: string;
  wave: number | null;
  beat: boolean;
  command: string;
}

export interface Recording {
  format: typeof RECORDING_FORMAT;
  version: number;
  source: "app" | "replay";
  created: string;
  config: SessionConfig;
  input: { frames: FrameRecord[]; events: EventRecord[] };
  updates: UpdateRecord[];
  result: SessionResult | null;
  result_unrounded: unknown;
  [key: string]: unknown;
}

const nullIfNaN = (v: number): number | null => (Number.isNaN(v) ? null : v);
const nanIfNull = (v: unknown): number => (typeof v === "number" ? v : Number.NaN);

/** FrameRecord of the core's GridArray (float64, already rounded) and scalars. */
export function frameRecord(
  tS: number,
  grid: ArrayLike<number>,
  dropped: number,
  accel: number,
  torch: number,
  lensId: number,
): FrameRecord {
  const cell_rgb: number[][] = [];
  const cell_clip: (number | null)[][] = [];
  for (let c = 0; c < CELLS; c++) {
    cell_rgb.push([grid[c * 3], grid[c * 3 + 1], grid[c * 3 + 2]]);
    cell_clip.push([nullIfNaN(grid[CELLS * 3 + c * 2]), nullIfNaN(grid[CELLS * 3 + c * 2 + 1])]);
  }
  return {
    t_s: tS,
    cell_rgb,
    cell_clip,
    dropped_since_prev: dropped,
    accel_hp_g: nullIfNaN(accel),
    torch_level: nullIfNaN(torch),
    lens_id: lensId,
  };
}

/** The core's GridArray of a stored frame. */
export function frameGrid(f: FrameRecord, out: Float64Array): Float64Array {
  for (let c = 0; c < CELLS; c++) {
    for (let k = 0; k < 3; k++) out[c * 3 + k] = nanIfNull(f.cell_rgb[c][k]);
    for (let k = 0; k < 2; k++) out[CELLS * 3 + c * 2 + k] = nanIfNull(f.cell_clip[c][k]);
  }
  return out;
}

/** A file to replay: an app recording (events with before_frame, replayed as delivered) or an emulated one (probe
 *  recordings, synthetic goldens: camera events at their times, the platform answers the core itself). */
export interface ReplayInput {
  config: Partial<SessionConfig>;
  frames: FrameRecord[];
  events: EventRecord[];
  emulated: boolean;
}

function fail(msg: string): never {
  throw new Error(`recording: ${msg}`);
}

function checkFrame(v: unknown, i: number): FrameRecord {
  const f = v as Partial<FrameRecord> | null;
  if (!f || typeof f.t_s !== "number" || !Number.isFinite(f.t_s)) fail(`frame ${i}: t_s must be a finite number`);
  const grid = (g: unknown, n: number) =>
    Array.isArray(g) && g.length === CELLS && g.every((c) => Array.isArray(c) && c.length === n);
  if (!grid(f.cell_rgb, 3) || !grid(f.cell_clip, 2)) fail(`frame ${i}: cell_rgb 16x3 and cell_clip 16x2 expected`);
  const dropped = f.dropped_since_prev ?? 0;
  if (!Number.isInteger(dropped) || dropped < 0) fail(`frame ${i}: dropped_since_prev must be a count`);
  return {
    t_s: f.t_s,
    cell_rgb: f.cell_rgb as number[][],
    cell_clip: f.cell_clip as (number | null)[][],
    dropped_since_prev: dropped,
    accel_hp_g: f.accel_hp_g ?? null,
    torch_level: f.torch_level ?? null,
    lens_id: f.lens_id ?? 0,
  };
}

const EVENT_NAMES = new Set<string>([
  "EXPOSURE_LOCKED",
  "EXPOSURE_CHANGED",
  "WB_CHANGED",
  "TORCH_LEVEL_CHANGED",
  "TORCH_UNAVAILABLE",
  "LENS_CHANGED",
  "FPS_CHANGED",
  "INTERRUPTED",
]);

function checkEvent(v: unknown, i: number, nFrames: number, emulated: boolean): EventRecord {
  const e = v as Partial<EventRecord> | null;
  if (!e || typeof e.type !== "string" || !EVENT_NAMES.has(e.type)) fail(`event ${i}: unknown type`);
  if (typeof e.t_s !== "number" || !Number.isFinite(e.t_s)) fail(`event ${i}: t_s must be a finite number`);
  const before = e.before_frame;
  if (!emulated && (!Number.isInteger(before) || (before as number) < 0 || (before as number) > nFrames)) {
    fail(`event ${i}: before_frame must be a frame index`);
  }
  return { before_frame: before ?? 0, t_s: e.t_s, type: e.type, value: typeof e.value === "number" ? e.value : 0 };
}

export function parseRecording(text: string): ReplayInput {
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(text);
  } catch (e) {
    fail(`not JSON (${(e as Error).message})`);
  }
  const input = root?.input as { frames?: unknown; events?: unknown } | undefined;
  if (!input || !Array.isArray(input.frames)) fail("input.frames missing");
  const emulated = root.platform_emulated === true;
  const frames = input.frames.map(checkFrame);
  if (frames.length === 0) fail("no frames");
  const rawEvents = input.events ?? [];
  if (!Array.isArray(rawEvents)) fail("input.events must be a list");
  const events = rawEvents.map((e, i) => checkEvent(e, i, frames.length, emulated));
  if (emulated) events.sort((a, b) => a.t_s - b.t_s);
  else if (events.some((e, i) => i > 0 && e.before_frame < events[i - 1].before_frame)) {
    fail("events must be in delivery order");
  }
  return { config: (root.config as Partial<SessionConfig>) ?? {}, frames, events, emulated };
}
