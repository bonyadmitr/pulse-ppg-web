// One session as the page sees it: the runner plus what goes to the screen (updates batched every 0.1 s of frame
// time, the grid every 0.2 s, the debug snapshot every second), the journal of states, hints, commands and events,
// and the recording at the end. Throttled by frame time, so a replay at any speed shows the same.

import type { CoreUpdate, DebugSnapshot, EventName, StateName } from "../core/codes";
import { GRID_LEN } from "../core/codes";
import { RECORDING_FORMAT, RECORDING_VERSION, type Recording } from "../session/recording";
import type { FrameInput, SessionEnd, SessionRunner } from "../session/runner";
import type { FromWorker, LogEntry, LogKind, Stats } from "./protocol";

const TICK_S = 0.1;
const GRID_S = 0.2;
const DEBUG_S = 1;
/** Every this many debug seconds the frame statistics also go into the journal of the recording. */
const STATS_LOG_EVERY = 10;

const r2 = (v: number): number => Math.round(v * 100) / 100;

export class LiveSession {
  private firstT: number | null = null;
  private lastTick = Number.NEGATIVE_INFINITY;
  private lastGrid = Number.NEGATIVE_INFINITY;
  private lastDebug = Number.NEGATIVE_INFINITY;
  private waves: number[] = [];
  private beats = 0;
  private state: StateName | null = null;
  private hint: string | null = null;
  private readonly log: LogEntry[] = [];
  private readonly featuresMs: number[] = [];
  private droppedTotal = 0;
  private secondFrames: { t: number; featuresMs: number; coreMs: number }[] = [];
  readonly errors: string[] = [];
  private end: SessionEnd | null = null;
  private debugCount = 0;

  constructor(
    readonly runner: SessionRunner,
    private readonly post: (m: FromWorker) => void,
    private readonly debug: () => DebugSnapshot,
  ) {}

  private elapsed(t: number | null): number | null {
    return t === null || this.firstT === null ? null : r2(t - this.firstT);
  }

  note(kind: LogKind, text: string, t: number | null = this.runner.lastFrameT): void {
    const entry = { t: this.elapsed(t), kind, text };
    this.log.push(entry);
    if (kind === "error") this.errors.push(text);
    this.post({ type: "log", entry });
  }

  /** Called by the runner for every event it delivers. */
  onEvent(type: EventName, value: number, tS: number): void {
    this.note("event", `${type} ${value}`, tS);
  }

  frame(f: FrameInput, featuresMs: number): CoreUpdate {
    if (this.firstT === null) this.firstT = f.tS;
    const u = this.runner.frame(f);
    this.featuresMs.push(r2(featuresMs));
    this.droppedTotal += f.dropped;
    this.secondFrames.push({ t: f.tS, featuresMs, coreMs: this.runner.coreMs[this.runner.coreMs.length - 1] });
    if (u.state !== this.state) {
      this.state = u.state;
      this.note("state", u.state);
    }
    if (u.hint !== this.hint) {
      this.hint = u.hint;
      this.note("hint", u.hint);
    }
    if (u.command.type !== "NONE") this.note("command", u.command.type);
    this.waves.push(Number.isFinite(u.wave) ? u.wave : 0);
    if (u.beat) this.beats++;
    const terminal = this.runner.ended;
    if (f.tS - this.lastTick >= TICK_S || terminal) this.flushTick(f.tS, u);
    if (f.tS - this.lastGrid >= GRID_S) {
      this.lastGrid = f.tS;
      this.post({ type: "grid", grid: Array.from(f.grid.subarray(0, GRID_LEN - 32)) });
    }
    if (f.tS - this.lastDebug >= DEBUG_S || terminal) {
      this.lastDebug = f.tS;
      this.postDebug(f.tS);
    }
    return u;
  }

  private flushTick(t: number, u: CoreUpdate): void {
    this.lastTick = t;
    this.post({ type: "tick", elapsed: this.elapsed(t) ?? 0, waves: this.waves, beats: this.beats, update: u });
    this.waves = [];
    this.beats = 0;
  }

  private postDebug(t: number): void {
    this.secondFrames = this.secondFrames.filter((s) => t - s.t < DEBUG_S);
    const n = this.secondFrames.length;
    const span = n > 1 ? this.secondFrames[n - 1].t - this.secondFrames[0].t : 0;
    const agg = (k: "featuresMs" | "coreMs") => {
      const v = this.secondFrames.map((s) => s[k]);
      return { mean: r2(v.reduce((a, b) => a + b, 0) / Math.max(1, n)), max: r2(Math.max(0, ...v)) };
    };
    const stats: Stats = {
      frames: this.runner.frames.length,
      fps: span > 0 ? r2((n - 1) / span) : 0,
      dropped: this.droppedTotal,
      featuresMs: agg("featuresMs"),
      coreMs: agg("coreMs"),
    };
    if (++this.debugCount % STATS_LOG_EVERY === 0) {
      const f = stats.featuresMs;
      const c = stats.coreMs;
      this.note(
        "platform",
        `stats: ${stats.fps} fps, ${stats.frames} frames, ${stats.dropped} dropped, features ${f.mean}/${f.max} ms, core ${c.mean}/${c.max} ms`,
        t,
      );
    }
    try {
      this.post({ type: "debug", snapshot: this.debug(), stats });
    } catch (e) {
      this.note("error", `debug: ${(e as Error).message}`);
    }
  }

  /** Ends the session (idempotent), posts the result with the recording and returns the end. */
  finish(source: Recording["source"], meta: Record<string, unknown>): SessionEnd {
    if (this.end) return this.end;
    try {
      this.end = this.runner.finish();
    } catch (e) {
      this.note("error", `core finalize: ${(e as Error).message}`);
      this.end = { result: null, resultUnrounded: null };
    }
    const r = this.runner;
    const recording: Recording = {
      format: RECORDING_FORMAT,
      version: RECORDING_VERSION,
      source,
      created: new Date().toISOString(),
      config: r.config,
      ...meta,
      platform_log: this.log,
      errors: this.errors,
      input: { frames: r.frames, events: r.events },
      updates: r.updates,
      result: this.end.result,
      result_unrounded: this.end.resultUnrounded,
      timing: { features_ms: this.featuresMs, core_ms: r.coreMs.map(r2) },
    };
    this.post({ type: "done", result: this.end.result, recording });
    return this.end;
  }
}
