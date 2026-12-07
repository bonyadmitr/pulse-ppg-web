/// <reference types="node" />
// The session around the real core (the vendored WebAssembly in Node): the web platform's answers to the core, and the
// recording it writes replays through ppg-replay (its WebAssembly build, `replay_summary`) to the same decisions.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { initSync, PpgCore, replay_summary } from "../../vendor/ppg-core/ppg_wasm.js";
import { GRID_LEN, isTerminal } from "../core/codes";
import { CELLS, roundFeature } from "../platform/features";
import { parseRecording, type SessionConfig } from "./recording";
import { replayRecording } from "./replay";
import { type CoreApi, SETTLE_RESPONSE_S, SessionRunner } from "./runner";

initSync({ module: readFileSync(new URL("../../vendor/ppg-core/ppg_wasm_bg.wasm", import.meta.url)) });

const CONFIG: SessionConfig = { model_id: "test", mode: "web_floating", wb_locked: true, linear_rgb: false };
const FPS = 60;

function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
}

/** Blood volume over one beat: quick rise, slow fall with a small notch. */
function pulseShape(phase: number): number {
  if (phase < 0.15) return Math.sin((phase / 0.15) * (Math.PI / 2));
  const fall = (phase - 0.15) / 0.85;
  return Math.exp(-3 * fall) + 0.12 * Math.exp(-(((fall - 0.3) / 0.06) ** 2));
}

interface Synth {
  seconds: number;
  bpm: number;
  fingerFrom: number;
  /** No pulse, only noise (a red object on the camera). */
  flat?: boolean;
  /** Finger lifted over [from, to) seconds. */
  gap?: [number, number];
  seed?: number;
}

/** Frames of a finger on the camera from `fingerFrom` s (dark before), already rounded like real features. */
function* synthFrames(s: Synth) {
  const noise = rng(s.seed ?? 7);
  const t0 = 12345.678;
  for (let i = 0; i < s.seconds * FPS; i++) {
    const t = i / FPS;
    const grid = new Float64Array(GRID_LEN);
    const finger = t >= s.fingerFrom && !(s.gap && t >= s.gap[0] && t < s.gap[1]);
    const pulse = s.flat ? 0 : pulseShape(((t * s.bpm) / 60) % 1);
    for (let c = 0; c < CELLS; c++) {
      const shade = 1 - 0.04 * (c % 4);
      const r = finger ? 0.6 * shade * (1 - 0.012 * pulse) + 0.0004 * noise() : 0.02 + 0.002 * noise();
      grid[c * 3] = roundFeature(r);
      grid[c * 3 + 1] = roundFeature(finger ? 0.09 * shade + 0.0002 * noise() : 0.02);
      grid[c * 3 + 2] = roundFeature(finger ? 0.06 * shade + 0.0002 * noise() : 0.02);
    }
    yield { tS: t0 + t, grid, dropped: 0, accel: 0.001 + 0.0005 * Math.abs(noise()), torch: 1, lensId: 0 };
  }
}

function run(s: Synth, before?: (r: SessionRunner) => void) {
  const core = new PpgCore();
  const runner = new SessionRunner(core as CoreApi, CONFIG, { answerSettle: true });
  before?.(runner);
  for (const f of synthFrames(s)) {
    runner.frame(f);
    if (runner.ended) break;
  }
  if (!runner.ended) runner.event("INTERRUPTED");
  const end = runner.finish();
  core.free();
  return { runner, ...end };
}

function recordingJson(runner: SessionRunner, end: { result: unknown; resultUnrounded: unknown }): string {
  return JSON.stringify({
    format: "pulse-ppg-recording",
    version: 2,
    config: runner.config,
    input: { frames: runner.frames, events: runner.events },
    updates: runner.updates,
    result: end.result,
    result_unrounded: end.resultUnrounded,
  });
}

const nan = (v: unknown) => (v === null || v === "NaN" ? Number.NaN : v);

describe("SessionRunner with the core", () => {
  const good = run({ seconds: 55, bpm: 72, fingerFrom: 1 });

  it("answers SETTLE_EXPOSURE with EXPOSURE_LOCKED(0) 0.5 s of frame time later, then measures", () => {
    const u = good.runner.updates;
    const settle = u.findIndex((x) => x.command === "SETTLE_EXPOSURE");
    expect(settle).toBeGreaterThan(0);
    const locked = good.runner.events.filter((e) => e.type === "EXPOSURE_LOCKED");
    expect(locked).toHaveLength(1);
    const e = locked[0];
    expect(e.value).toBe(0);
    const at = e.before_frame - 1;
    expect(e.t_s).toBe(u[at].t_s);
    expect(u[at].t_s - u[settle].t_s).toBeGreaterThanOrEqual(SETTLE_RESPONSE_S);
    expect(u[at - 1].t_s - u[settle].t_s).toBeLessThan(SETTLE_RESPONSE_S);
    expect(u[e.before_frame].state).toBe("MEASURING");
  });

  it("measures the synthetic finger: a result near the true rate", () => {
    expect(good.result?.status).toBe("completed");
    expect(Math.abs((good.result?.pulse_bpm ?? 0) - 72)).toBeLessThanOrEqual(2);
    expect(good.runner.updates.some((x) => x.live_bpm > 0)).toBe(true);
  });

  it("stops at the terminal state: the last update ends the session and asks the torch off", () => {
    const last = good.runner.updates[good.runner.updates.length - 1];
    expect(isTerminal(last.state as "COMPLETED")).toBe(true);
    expect(last.command).toBe("TORCH_OFF");
  });

  it("the recording replays through ppg-replay to the same updates and result", () => {
    const summary = JSON.parse(replay_summary("synthetic", recordingJson(good.runner, good)));
    const ours = good.runner.updates;
    expect(summary.updates).toHaveLength(ours.length);
    summary.updates.forEach((r: Record<string, unknown>, i: number) => {
      const o = ours[i];
      expect([r.t_s, r.state, r.live_bpm, r.quality, r.hint, r.beat, (r.command as { type: string }).type]).toEqual([
        o.t_s,
        o.state,
        o.live_bpm,
        o.quality,
        o.hint,
        o.beat,
        o.command,
      ]);
      expect(Object.is(nan(r.clean_s), nan(o.clean_s))).toBe(true);
      expect(Object.is(nan(r.wave), nan(o.wave))).toBe(true);
    });
    expect(summary.result).toEqual(good.result);
    expect(summary.result_unrounded).toEqual(good.resultUnrounded);
  });

  async function replayed(source: ReturnType<typeof run>) {
    const rec = parseRecording(recordingJson(source.runner, source));
    expect(rec.emulated).toBe(false);
    const core = new PpgCore();
    const again = new SessionRunner(core as CoreApi, CONFIG, { answerSettle: false });
    const end = await replayRecording(rec, again);
    const out = { again, end, result: again.finish().result };
    core.free();
    return out;
  }

  it("an app recording replayed in the app (its recorded events) gives the same session", async () => {
    const r = await replayed(good);
    expect(r.end).toBe("session ended");
    expect(r.again.updates).toEqual(good.runner.updates);
    expect(r.again.events).toEqual(good.runner.events);
    expect(r.result).toEqual(good.result);
  });

  it("a session stopped by the user replays without an extra INTERRUPTED", async () => {
    const stopped = run({ seconds: 15, bpm: 72, fingerFrom: 1 });
    expect(stopped.runner.events.at(-1)?.type).toBe("INTERRUPTED");
    const r = await replayed(stopped);
    expect(r.again.events).toEqual(stopped.runner.events);
    expect(r.again.updates).toEqual(stopped.runner.updates);
    expect(r.result).toEqual(stopped.result);
  });

  it("the frame that crashes the core is already in the recording", () => {
    let n = 0;
    const core: CoreApi = {
      start: () => {},
      push_frame: () => {
        if (++n === 3) throw new Error("unreachable");
        return new Float64Array([2, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      },
      push_event: () => {},
      finalize: () => "{}",
      finalize_unrounded: () => "{}",
      state: () => 2,
    };
    const runner = new SessionRunner(core, CONFIG, { answerSettle: true });
    const frames = synthFrames({ seconds: 1, bpm: 72, fingerFrom: 0 });
    expect(() => {
      for (const f of frames) runner.frame(f);
    }).toThrow("unreachable");
    expect(runner.frames).toHaveLength(3);
    expect(runner.updates).toHaveLength(2);
  });

  it("finger lifted while settling: the pending lock answer is dropped and re-armed by the next SETTLE", () => {
    const u = good.runner.updates;
    const settleT = u[u.findIndex((x) => x.command === "SETTLE_EXPOSURE")].t_s - u[0].t_s;
    const s = run({ seconds: 8, bpm: 72, fingerFrom: 1, gap: [settleT + 0.05, settleT + 1.5] });
    const settles = s.runner.updates.filter((x) => x.command === "SETTLE_EXPOSURE");
    const locks = s.runner.events.filter((e) => e.type === "EXPOSURE_LOCKED");
    expect(settles).toHaveLength(2);
    expect(locks).toHaveLength(1);
    expect(locks[0].t_s - settles[1].t_s).toBeGreaterThanOrEqual(SETTLE_RESPONSE_S);
    expect(s.runner.updates[locks[0].before_frame - 1].state).toBe("SETTLING");
  });

  it("an event before the first frame waits for it and carries its time", () => {
    const s = run({ seconds: 3, bpm: 72, fingerFrom: 0 }, (r) => r.event("TORCH_UNAVAILABLE"));
    expect(s.runner.events[0]).toEqual({
      before_frame: 0,
      t_s: s.runner.frames[0].t_s,
      type: "TORCH_UNAVAILABLE",
      value: 0,
    });
    expect(s.result?.failure_reason).toBe("torch_unavailable");
    expect(s.runner.frames).toHaveLength(1);
  });

  it("no pulse on a red object: no live number and no result (R9)", () => {
    const s = run({ seconds: 50, bpm: 72, fingerFrom: 1, flat: true, seed: 3 });
    expect(s.runner.updates.every((x) => x.live_bpm === 0)).toBe(true);
    expect(s.result?.status).toBe("failed");
  });
});
