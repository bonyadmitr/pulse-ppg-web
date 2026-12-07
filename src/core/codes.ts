// Codes of the core interface (spec §10) as the WebAssembly build returns them (vendor/ppg-core/ppg_wasm.d.ts).

export const STATES = ["IDLE", "PREPARING", "WAITING_FINGER", "SETTLING", "MEASURING", "COMPLETED", "FAILED"] as const;
export const QUALITIES = ["NONE", "BAD", "FAIR", "GOOD"] as const;
export const HINTS = [
  "NONE",
  "PLACE_FINGER",
  "COVER_LENS",
  "COVER_FLASH",
  "NO_PULSE",
  "HOLD_STILL",
  "TORCH_UNAVAILABLE",
  "LOW_FPS",
  "AMBIGUOUS",
] as const;
export const COMMANDS = ["NONE", "SETTLE_EXPOSURE", "LOCK_EXPOSURE", "TORCH_OFF", "REDUCE_FPS"] as const;
export const EVENTS = {
  EXPOSURE_LOCKED: 1,
  EXPOSURE_CHANGED: 2,
  WB_CHANGED: 3,
  TORCH_LEVEL_CHANGED: 4,
  TORCH_UNAVAILABLE: 5,
  LENS_CHANGED: 6,
  FPS_CHANGED: 7,
  INTERRUPTED: 8,
} as const;

export type StateName = (typeof STATES)[number];
export type QualityName = (typeof QUALITIES)[number];
export type HintName = (typeof HINTS)[number];
export type CommandName = (typeof COMMANDS)[number];
export type EventName = keyof typeof EVENTS;

/** cell_rgb 16x3, then cell_clip 16x2 (GridArray of the core). */
export const GRID_LEN = 80;
/** dropped, accel_hp_g, exposure_s, iso, wb_r, wb_g, wb_b, torch_level, lens_id (MetaArray of the core). */
export const META_LEN = 9;

export interface Command {
  type: CommandName;
  a: number;
  b: number;
  c: number;
}

export interface CoreUpdate {
  state: StateName;
  cleanS: number;
  targetS: number;
  liveBpm: number;
  quality: QualityName;
  hint: HintName;
  wave: number;
  beat: boolean;
  command: Command;
}

function name<T extends readonly string[]>(table: T, code: number, what: string): T[number] {
  const n = table[code];
  if (n === undefined) throw new Error(`unknown ${what} code ${code}`);
  return n;
}

export function decodeUpdate(u: ArrayLike<number>): CoreUpdate {
  if (u.length !== 12) throw new Error(`CoreUpdate must have 12 numbers, got ${u.length}`);
  return {
    state: name(STATES, u[0], "state"),
    cleanS: u[1],
    targetS: u[2],
    liveBpm: u[3],
    quality: name(QUALITIES, u[4], "quality"),
    hint: name(HINTS, u[5], "hint"),
    wave: u[6],
    beat: u[7] !== 0,
    command: { type: name(COMMANDS, u[8], "command"), a: u[9], b: u[10], c: u[11] },
  };
}

export const isTerminal = (s: StateName): boolean => s === "COMPLETED" || s === "FAILED";

export type FailureReason =
  | "interrupted"
  | "torch_unavailable"
  | "no_finger"
  | "low_fps"
  | "partial_cover"
  | "motion"
  | "no_pulse"
  | "low_quality";

/** Result JSON of the core (spec v1.2 §7.5 + log of spec v2 §4.13). */
export interface SessionResult {
  status: "completed" | "failed";
  failure_reason: FailureReason | null;
  pulse_bpm: number | null;
  quality: "good" | "fair" | null;
  rhythm_note: "none" | "irregular_intervals" | "alternating";
  clean_seconds: number;
  beats: { total: number; accepted: number };
  rr_ms: { t_s: number; rr: number; flag: "ok" | "missed" | "outlier" }[];
  hrv: { rmssd_ms: number | null; valid: boolean };
  signal: { candidate: string | null; snr_db: number | null; pi_percent: number | null };
  device: { model: string; camera: number | null; fps: number | null; torch_level: number | null };
  algo_version: string;
  log: Record<string, unknown> & { early?: boolean; check_a?: boolean };
}

/** Debug snapshot JSON of the core (spec v2 §5). Non-finite numbers come as the strings "NaN", "Infinity". */
export type Num = number | string;

export interface DebugSnapshot {
  t_s: Num;
  state: StateName;
  contact: { rg: Num; rb: Num; luma: Num; cov_cv: Num; dark_cells: Num; clip_r: Num; mean_r: Num } | null;
  finger_raw: boolean;
  finger: boolean;
  fps: Num | null;
  fps_ok: boolean;
  clean_s: Num;
  live_bpm: number;
  working: number | null;
  candidates: {
    name: string;
    snr_db: Num;
    coherence: Num;
    level: QualityName;
    score: Num;
    t_hat_s: Num;
    t_hat_source: string;
    r_med: Num;
    q: Num;
    alt: boolean;
    ambiguous: boolean;
    invalid: boolean;
  }[];
  segments: { t0_s: Num; duration_s: Num }[];
  beats: { t_s: Num; amp: Num; outcome: string; corr: Num }[];
  rr: { t_s: Num; rr_s: Num; flag: string }[];
}
