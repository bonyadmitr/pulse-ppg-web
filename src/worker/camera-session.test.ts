// Safety logic of a camera session (A6) on a fake track, a fake frame reader and fake timers: the watchdog, the torch
// limit, the torch kept on, a stop before the first frame. The core is a stand-in that never ends a session by itself,
// so every end here comes from the platform.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionConfig } from "../session/recording";
import { type CoreApi, SessionRunner } from "../session/runner";
import { type CameraHost, runCamera, TORCH_MAX_S } from "./camera-session";
import { LiveSession } from "./live-session";
import type { FromWorker, StopReason } from "./protocol";

const CONFIG: SessionConfig = { model_id: "test", mode: "web_floating", wb_locked: false, linear_rgb: false };
const SIDE = 16;

function fakeCore(): CoreApi {
  let state = 2;
  return {
    start: () => {},
    push_frame: () => new Float64Array([state, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    push_event: (_t, kind) => {
      if (kind === 8 || kind === 5) state = 6;
    },
    finalize: () => JSON.stringify({ status: "failed", failure_reason: state === 6 ? "interrupted" : null }),
    finalize_unrounded: () => "{}",
    state: () => state,
  };
}

function fakeFrame(tS: number): VideoFrame {
  return {
    timestamp: tS * 1e6,
    format: "RGBA",
    codedWidth: SIDE,
    codedHeight: SIDE,
    visibleRect: { width: SIDE, height: SIDE },
    colorSpace: {},
    allocationSize: () => SIDE * SIDE * 4,
    copyTo: async (buf: Uint8Array) => {
      buf.fill(120);
      return [{ offset: 0, stride: SIDE * 4 }];
    },
    close: () => {},
  } as unknown as VideoFrame;
}

/** Frames at `fps` for `seconds` of frame time, then nothing until cancelled. */
function fakeReader(fps: number, seconds: number) {
  let i = 0;
  let cancelled = false;
  let stalled: ((v: ReadableStreamReadResult<VideoFrame>) => void) | null = null;
  return {
    read(): Promise<ReadableStreamReadResult<VideoFrame>> {
      if (cancelled) return Promise.resolve({ done: true, value: undefined });
      if (i / fps >= seconds) {
        return new Promise((r) => {
          stalled = r;
        });
      }
      const t = 1000 + i++ / fps;
      return new Promise((r) => setTimeout(() => r({ done: false, value: fakeFrame(t) }), 1000 / fps));
    },
    cancel(): Promise<void> {
      cancelled = true;
      stalled?.({ done: true, value: undefined });
      return Promise.resolve();
    },
  } as unknown as ReadableStreamDefaultReader<VideoFrame>;
}

function fakeTrack() {
  const settings = { torch: false, whiteBalanceMode: "continuous" };
  const applied: Record<string, unknown>[] = [];
  const state = { torchWorks: true };
  const stop = vi.fn();
  const track = {
    getCapabilities: () => ({ torch: true, whiteBalanceMode: ["manual", "continuous"] }),
    getSettings: () => ({ ...settings }),
    applyConstraints: async (c: { advanced: Record<string, unknown>[] }) => {
      const a = c.advanced[0];
      applied.push(a);
      if ("torch" in a) settings.torch = a.torch === true && state.torchWorks;
      if ("whiteBalanceMode" in a) settings.whiteBalanceMode = String(a.whiteBalanceMode);
    },
    stop,
  } as unknown as MediaStreamTrack;
  return { track, settings, applied, state, trackStop: stop };
}

function start(seconds: number, fps = 30) {
  const posts: FromWorker[] = [];
  let stopFn: ((r: StopReason) => void) | null = null;
  const host: CameraHost = {
    post: (m) => posts.push(m),
    newSession: (config) => {
      let session: LiveSession | null = null;
      const runner = new SessionRunner(fakeCore(), config, {
        answerSettle: true,
        onEvent: (e) => session?.onEvent(e.type, e.value, e.t_s),
      });
      session = new LiveSession(
        runner,
        (m) => posts.push(m),
        () => {
          throw new Error("no debug");
        },
      );
      return { core: { free: () => {} }, session };
    },
    openReader: () => fakeReader(fps, seconds),
    accel: () => Number.NaN,
    setStop: (stop) => {
      stopFn = stop;
    },
  };
  const t = fakeTrack();
  const running = runCamera(host, t.track, CONFIG, {});
  const done = () => posts.filter((m) => m.type === "done");
  const recording = () => {
    const d = done()[0];
    if (d?.type !== "done") throw new Error("no done message");
    return d.recording;
  };
  const log = () => (recording().platform_log as { text: string }[]).map((e) => e.text).join("\n");
  const lastTorch = () => t.applied.filter((a) => "torch" in a).at(-1)?.torch;
  return { ...t, running, done, recording, log, lastTorch, stop: (r: StopReason) => stopFn?.(r) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("camera session safety (A6)", () => {
  it("watchdog: no frame for 1 s turns the torch off, records INTERRUPTED and ends once", async () => {
    const s = start(2);
    await vi.advanceTimersByTimeAsync(4000);
    await s.running;
    expect(s.done()).toHaveLength(1);
    expect(s.lastTorch()).toBe(false);
    expect(s.trackStop).toHaveBeenCalled();
    expect(s.recording().input.events.at(-1)?.type).toBe("INTERRUPTED");
    expect(s.log()).toMatch(/watchdog/);
  });

  it("torch at most 60 s from the first frame, whatever the core does", async () => {
    const s = start(Number.POSITIVE_INFINITY, 10);
    await vi.advanceTimersByTimeAsync((TORCH_MAX_S - 1) * 1000);
    expect(s.done()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4000);
    await s.running;
    expect(s.done()).toHaveLength(1);
    expect(s.log()).toMatch(/torch limit/);
    expect(s.lastTorch()).toBe(false);
  });

  it("a torch that went off is turned on again and reported as a level change", async () => {
    const s = start(Number.POSITIVE_INFINITY);
    await vi.advanceTimersByTimeAsync(3000);
    s.settings.torch = false;
    await vi.advanceTimersByTimeAsync(1500);
    expect(s.settings.torch).toBe(true);
    s.stop("user");
    await vi.advanceTimersByTimeAsync(1000);
    await s.running;
    const types = s.recording().input.events.map((e) => e.type);
    expect(types).toEqual(["TORCH_LEVEL_CHANGED", "INTERRUPTED"]);
    expect(s.log()).toMatch(/stopped by user/);
  });

  it("a torch that stays off (heat) ends the session as TORCH_UNAVAILABLE, not by level changes", async () => {
    const s = start(Number.POSITIVE_INFINITY);
    await vi.advanceTimersByTimeAsync(3000);
    s.state.torchWorks = false;
    s.settings.torch = false;
    await vi.advanceTimersByTimeAsync(6000);
    await s.running;
    const types = s.recording().input.events.map((e) => e.type);
    expect(types).toEqual(["TORCH_UNAVAILABLE"]);
    expect(s.done()).toHaveLength(1);
  });

  it("a stop before the first frame ends the session at once without frames", async () => {
    const s = start(Number.POSITIVE_INFINITY);
    s.stop("hidden");
    await vi.advanceTimersByTimeAsync(1000);
    await s.running;
    expect(s.done()).toHaveLength(1);
    expect(s.recording().input.frames).toHaveLength(0);
    expect(s.trackStop).toHaveBeenCalled();
    expect(s.lastTorch()).toBe(false);
  });
});
