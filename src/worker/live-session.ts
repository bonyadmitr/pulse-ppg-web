// One session as the page sees it: the runner plus what goes to the screen (updates batched every 0.1 s of frame
// time), the journal of states, hints, commands, events and frame statistics every 10 s, and the recording at the end.

import type { CoreUpdate, EventName, StateName } from "../core/codes";
import { RECORDING_FORMAT, RECORDING_VERSION, type Recording } from "../session/recording";
import type { FrameInput, SessionEnd, SessionRunner } from "../session/runner";
import type { FromWorker, LogEntry, LogKind } from "./protocol";

const TICK_S = 0.1;
/** Frame statistics go into the journal of the recording this often (frame time). */
const STATS_S = 10;

const r2 = (v: number): number => Math.round(v * 100) / 100;

export class LiveSession {
  private firstT: number | null = null;
  private lastTick = Number.NEGATIVE_INFINITY;
  private lastStats: number | null = null;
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

  constructor(
    readonly runner: SessionRunner,
    private readonly post: (m: FromWorker) => void,
  ) {}

  private elapsed(t: number | null): number | null {
    return t === null || this.firstT === null ? null : r2(t - this.firstT);
  }

  /** Into the recording's journal; `echo` also posts it to the page (false for lines the page already has). */
  note(kind: LogKind, text: string, t: number | null = this.runner.lastFrameT, echo = true): void {
    const entry = { t: this.elapsed(t), kind, text };
    this.log.push(entry);
    if (kind === "error") this.errors.push(text);
    if (echo) this.post({ type: "log", entry });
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
    this.lastStats ??= f.tS;
    if (f.tS - this.lastStats >= STATS_S) {
      this.logStats(f.tS);
      this.lastStats = f.tS;
    }
    return u;
  }

  private flushTick(t: number, u: CoreUpdate): void {
    this.lastTick = t;
    this.post({ type: "tick", waves: this.waves, beats: this.beats, update: u });
    this.waves = [];
    this.beats = 0;
  }

  /** Frame rate, drops and the time of features and core over the last STATS_S of frame time, into the journal. */
  private logStats(t: number): void {
    this.secondFrames = this.secondFrames.filter((s) => t - s.t < STATS_S);
    const n = this.secondFrames.length;
    const span = n > 1 ? this.secondFrames[n - 1].t - this.secondFrames[0].t : 0;
    const agg = (k: "featuresMs" | "coreMs") => {
      const v = this.secondFrames.map((s) => s[k]);
      return `${r2(v.reduce((a, b) => a + b, 0) / Math.max(1, n))}/${r2(Math.max(0, ...v))}`;
    };
    const fps = span > 0 ? r2((n - 1) / span) : 0;
    this.note(
      "platform",
      `stats: ${fps} fps, ${this.runner.frames.length} frames, ${this.droppedTotal} dropped, features ${agg("featuresMs")} ms, core ${agg("coreMs")} ms`,
      t,
    );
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
