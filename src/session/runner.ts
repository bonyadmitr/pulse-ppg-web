// The platform side of one session around the core (design §4.3): frames and events go into the core strictly in
// order (A4) and into the recording exactly as delivered; the web answers SETTLE_EXPOSURE with EXPOSURE_LOCKED(0)
// ("not converged": Safari cannot lock exposure, D7) 0.5 s of frame time later. Camera, torch and watchdog are the
// caller's: this class has no clock and no I/O, so a recording replays to the same decisions.

import {
  type CoreUpdate,
  decodeUpdate,
  EVENTS,
  type EventName,
  GRID_LEN,
  isTerminal,
  META_LEN,
  type SessionResult,
} from "../core/codes";
import { type EventRecord, type FrameRecord, frameRecord, type SessionConfig, type UpdateRecord } from "./recording";

/** The part of `PpgCore` (vendor/ppg-core) a session needs. */
export interface CoreApi {
  start(configJson: string): void;
  push_frame(tS: number, grid: Float32Array, meta: Float64Array): Float64Array;
  push_event(tS: number, kind: number, value: number): void;
  finalize(): string;
  finalize_unrounded(): string;
  /** SessionState code (5 Completed, 6 Failed). */
  state(): number;
}

/** Design §4.3: Safari has no exposure lock; EXPOSURE_LOCKED(0) follows SETTLE_EXPOSURE after 0.5 s. */
export const SETTLE_RESPONSE_S = 0.5;

export interface FrameInput {
  tS: number;
  /** GridArray layout, values already rounded by `roundFeature` (NaN = unknown clipping). */
  grid: Float64Array;
  dropped: number;
  /** g; NaN = no sensor. Stored as given: the camera path rounds it (`roundFeature`) to keep recordings small. */
  accel: number;
  /** 0..1; NaN = unknown. */
  torch: number;
  lensId: number;
}

export interface RunnerOptions {
  /** Answer SETTLE_EXPOSURE with EXPOSURE_LOCKED(0): the live web platform and emulated replays. False when
   *  replaying an app recording whose events are delivered as recorded. */
  answerSettle: boolean;
  onEvent?: (e: EventRecord) => void;
}

export interface SessionEnd {
  /** Null only when the core failed (a panic): the recording is still kept. */
  result: SessionResult | null;
  resultUnrounded: unknown;
}

const nullIfNaN = (v: number): number | null => (Number.isNaN(v) ? null : v);

export function updateRecord(tS: number, u: CoreUpdate): UpdateRecord {
  return {
    t_s: tS,
    state: u.state,
    clean_s: nullIfNaN(u.cleanS),
    live_bpm: u.liveBpm,
    quality: u.quality,
    hint: u.hint,
    wave: nullIfNaN(u.wave),
    beat: u.beat,
    command: u.command.type,
  };
}

export class SessionRunner {
  readonly frames: FrameRecord[] = [];
  readonly events: EventRecord[] = [];
  readonly updates: UpdateRecord[] = [];
  /** Time of `push_frame` per frame, ms. */
  readonly coreMs: number[] = [];
  private lastT: number | null = null;
  private pending: { type: EventName; value: number }[] = [];
  private lockDue: number | null = null;
  private terminal = false;
  private readonly grid32 = new Float32Array(GRID_LEN);
  private readonly meta = new Float64Array(META_LEN);

  constructor(
    private readonly core: CoreApi,
    readonly config: SessionConfig,
    private readonly opts: RunnerOptions,
  ) {
    core.start(JSON.stringify(config));
  }

  /** The session reached Completed or Failed: no more frames needed. */
  get ended(): boolean {
    return this.terminal;
  }

  /** `t_s` of the last frame pushed (null before the first). */
  get lastFrameT(): number | null {
    return this.lastT;
  }

  /** A platform event now: it carries the `t_s` of the last frame pushed; before the first frame it waits for it. */
  event(type: EventName, value = 0): void {
    if (this.lastT === null) this.pending.push({ type, value });
    else this.deliver(this.lastT, type, value);
  }

  /** An event with its own time (events of a recording being replayed). */
  eventAt(tS: number, type: EventName, value = 0): void {
    this.deliver(tS, type, value);
  }

  /** Recorded before the core sees it: an input that crashes the core is in the recording. */
  private deliver(tS: number, type: EventName, value: number): void {
    const e = { before_frame: this.frames.length, t_s: tS, type, value };
    this.events.push(e);
    this.opts.onEvent?.(e);
    this.core.push_event(tS, EVENTS[type], value);
    const s = this.core.state();
    if (s === 5 || s === 6) this.terminal = true;
  }

  frame(f: FrameInput): CoreUpdate {
    for (const e of this.pending.splice(0)) this.deliver(f.tS, e.type, e.value);
    this.grid32.set(f.grid);
    this.meta.fill(Number.NaN);
    this.meta[0] = f.dropped;
    this.meta[1] = f.accel;
    this.meta[7] = f.torch;
    this.meta[8] = f.lensId;
    this.frames.push(frameRecord(f.tS, f.grid, f.dropped, f.accel, f.torch, f.lensId));
    const t0 = performance.now();
    const u = decodeUpdate(this.core.push_frame(f.tS, this.grid32, this.meta));
    this.coreMs.push(performance.now() - t0);
    this.updates.push(updateRecord(f.tS, u));
    this.lastT = f.tS;
    if (isTerminal(u.state)) this.terminal = true;
    if (u.state !== "SETTLING") this.lockDue = null;
    else if (u.command.type === "SETTLE_EXPOSURE" && this.opts.answerSettle) this.lockDue = f.tS + SETTLE_RESPONSE_S;
    else if (this.lockDue !== null && f.tS >= this.lockDue) {
      this.lockDue = null;
      this.deliver(f.tS, "EXPOSURE_LOCKED", 0);
    }
    return u;
  }

  finish(): SessionEnd {
    return { result: JSON.parse(this.core.finalize()), resultUnrounded: JSON.parse(this.core.finalize_unrounded()) };
  }
}
