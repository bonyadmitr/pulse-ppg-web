// The camera in the worker on a fake track, a fake frame reader and fake timers: the safety logic (A6: watchdog,
// torch limit, torch kept on, stop), one measurement per camera with a new attempt after a reset (D29, D30) and the
// debug journal. The core is a stand-in whose sessions end when a test says so, so every other end comes from the
// platform.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionConfig } from "../session/recording";
import { type CoreApi, SessionRunner } from "../session/runner";
import { type CameraControl, type CameraHost, runCamera, TORCH_MAX_S } from "./camera-session";
import { LiveSession } from "./live-session";
import type { FromWorker } from "./protocol";

const CONFIG: SessionConfig = { model_id: "test", mode: "web_floating", wb_locked: false, linear_rgb: false };
const SIDE = 16;

type Rgb = [number, number, number];
const FINGER: Rgb = [200, 25, 20];

/** Ends of the fake core's sessions, in order: after that many frames, with that result; missing = never ends.
 *  `reset`: MEASURING from frame `frames / 2`, back to WAITING_FINGER at `frames` (the core's reset). */
type Plan = { frames: number; reason: string | null; reset?: boolean }[];

function fakeCore(plan: Plan, index: number): CoreApi {
  let state = 2;
  let reason: string | null = null;
  let frames = 0;
  return {
    start: () => {},
    push_frame: () => {
      frames++;
      const end = plan[index];
      if (end?.reset) {
        if (frames >= end.frames) state = 2;
        else if (frames >= end.frames / 2) state = 4;
      } else if (state === 2 && end && frames >= end.frames) {
        state = end.reason === null ? 5 : 6;
        reason = end.reason;
      }
      return new Float64Array([state, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    },
    push_event: (_t, kind) => {
      if (state !== 2) return;
      if (kind === 8) [state, reason] = [6, "interrupted"];
      if (kind === 5) [state, reason] = [6, "torch_unavailable"];
    },
    finalize: () =>
      JSON.stringify({ status: state === 5 ? "completed" : "failed", failure_reason: state === 5 ? null : reason }),
    finalize_unrounded: () => "{}",
    state: () => state,
  };
}

function fakeFrame(tS: number, rgb: Rgb): VideoFrame {
  return {
    timestamp: tS * 1e6,
    format: "RGBA",
    codedWidth: SIDE,
    codedHeight: SIDE,
    visibleRect: { width: SIDE, height: SIDE },
    colorSpace: {},
    allocationSize: () => SIDE * SIDE * 4,
    copyTo: async (buf: Uint8Array) => {
      for (let i = 0; i < SIDE * SIDE; i++) buf.set([...rgb, 255], i * 4);
      return [{ offset: 0, stride: SIDE * 4 }];
    },
    close: () => {},
  } as unknown as VideoFrame;
}

/** Frames at `fps` for `seconds` of frame time showing `scene()`, then nothing until cancelled. */
function fakeReader(fps: number, seconds: number, scene: () => Rgb) {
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
      return new Promise((r) => setTimeout(() => r({ done: false, value: fakeFrame(t, scene()) }), 1000 / fps));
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
  const state = { torchWorks: true, delayMs: 0 };
  const stop = vi.fn();
  const track = {
    getCapabilities: () => ({ torch: true, whiteBalanceMode: ["manual", "continuous"] }),
    getSettings: () => ({ ...settings }),
    applyConstraints: async (c: { advanced: Record<string, unknown>[] }) => {
      const a = c.advanced[0];
      if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs));
      applied.push(a);
      if ("torch" in a) settings.torch = a.torch === true && state.torchWorks;
      if ("whiteBalanceMode" in a) settings.whiteBalanceMode = String(a.whiteBalanceMode);
    },
    stop,
  } as unknown as MediaStreamTrack;
  return { track, settings, applied, state, trackStop: stop };
}

function start(seconds: number, opts: { fps?: number; plan?: Plan; freeThrows?: boolean; torchDelayMs?: number } = {}) {
  const fps = opts.fps ?? 30;
  const plan = opts.plan ?? [];
  const posts: FromWorker[] = [];
  const scene = { rgb: FINGER as Rgb };
  let control: CameraControl | null = null;
  let sessions = 0;
  const host: CameraHost = {
    post: (m) => posts.push(m),
    newSession: (config) => {
      let session: LiveSession | null = null;
      const runner = new SessionRunner(fakeCore(plan, sessions++), config, {
        answerSettle: true,
        onEvent: (e) => session?.onEvent(e.type, e.value, e.t_s),
      });
      session = new LiveSession(runner, (m) => posts.push(m));
      const free = () => {
        if (opts.freeThrows) throw new Error("free failed");
      };
      return { core: { free }, session };
    },
    openReader: () => fakeReader(fps, seconds, () => scene.rgb),
    setControl: (c) => {
      control = c;
    },
  };
  const t = fakeTrack();
  t.state.delayMs = opts.torchDelayMs ?? 0;
  const running = runCamera(host, t.track, CONFIG, {}).catch(() => {});
  const of = <K extends FromWorker["type"]>(type: K) =>
    posts.filter((m): m is Extract<FromWorker, { type: K }> => m.type === type);
  const recording = (i = 0) => {
    const d = of("done")[i];
    if (!d) throw new Error("no done message");
    return d.recording;
  };
  const log = (i = 0) => (recording(i).platform_log as { text: string }[]).map((e) => e.text).join("\n");
  const lastTorch = () => t.applied.filter((a) => "torch" in a).at(-1)?.torch;
  const advance = (s: number) => vi.advanceTimersByTimeAsync(s * 1000);
  return {
    ...t,
    running,
    of,
    recording,
    log,
    lastTorch,
    advance,
    scene,
    sessions: () => sessions,
    control: () => control,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("camera safety (A6)", () => {
  it("watchdog: no frame for 1 s turns the torch off, records INTERRUPTED and ends the camera once", async () => {
    const s = start(2);
    await s.advance(4);
    await s.running;
    expect(s.of("done")).toHaveLength(1);
    expect(s.of("camera-end")).toHaveLength(1);
    expect(s.lastTorch()).toBe(false);
    expect(s.trackStop).toHaveBeenCalled();
    expect(s.recording().input.events.at(-1)?.type).toBe("INTERRUPTED");
    expect(s.log()).toMatch(/watchdog/);
  });

  it("torch at most 60 s from the first frame of a session, whatever the core does", async () => {
    const s = start(Number.POSITIVE_INFINITY, { fps: 10 });
    await s.advance(TORCH_MAX_S - 1);
    expect(s.of("done")).toHaveLength(0);
    await s.advance(4);
    await s.running;
    expect(s.of("done")).toHaveLength(1);
    expect(s.log()).toMatch(/torch limit/);
    expect(s.lastTorch()).toBe(false);
  });

  it("a torch that went off is turned on again and reported as a level change", async () => {
    const s = start(Number.POSITIVE_INFINITY);
    await s.advance(3);
    s.settings.torch = false;
    await s.advance(1.5);
    expect(s.settings.torch).toBe(true);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
    const types = s.recording().input.events.map((e) => e.type);
    expect(types).toEqual(["TORCH_LEVEL_CHANGED", "INTERRUPTED"]);
    expect(s.log()).toMatch(/stopped by user/);
  });

  it("a torch that stays off (heat) ends the session as TORCH_UNAVAILABLE and the camera with it", async () => {
    const s = start(Number.POSITIVE_INFINITY);
    await s.advance(3);
    s.state.torchWorks = false;
    s.settings.torch = false;
    await s.advance(6);
    await s.running;
    const types = s.recording().input.events.map((e) => e.type);
    expect(types).toEqual(["TORCH_UNAVAILABLE"]);
    expect(s.of("done")).toHaveLength(1);
    expect(s.of("camera-end")).toHaveLength(1);
    expect(s.trackStop).toHaveBeenCalled();
  });

  it("a stop before the first frame ends the camera at once without a session, and nothing ticks after", async () => {
    const s = start(Number.POSITIVE_INFINITY);
    s.control()?.stop("hidden");
    await s.advance(1);
    await s.running;
    expect(s.of("done")).toHaveLength(0);
    expect(s.of("camera-end")).toHaveLength(1);
    expect(s.trackStop).toHaveBeenCalled();
    const posted = s.of("log").length;
    await s.advance(10);
    expect(s.of("log")).toHaveLength(posted);
  });
});

describe("one measurement per camera (D29, D30)", () => {
  it("after a result the torch goes off and the camera ends at once", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 30, reason: null }] });
    await s.advance(2);
    await s.running;
    expect(s.of("done")).toHaveLength(1);
    expect(s.of("camera-end")).toHaveLength(1);
    expect(s.lastTorch()).toBe(false);
    expect(s.trackStop).toHaveBeenCalled();
    expect(s.sessions()).toBe(1);
  });

  it("a core reset (finger gone > 2 s) ends the attempt and starts a new session with its own budget", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 60, reason: null, reset: true }] });
    await s.advance(2.5);
    expect(s.of("restart")).toHaveLength(1);
    expect(s.of("done")).toHaveLength(1);
    expect(s.recording(0).restart).toBe("finger gone > 2 s");
    const first = s.recording(0);
    const bright = first.bright_share as { share: number[]; thr: number[]; mean_v: number[] };
    expect(bright.share).toHaveLength(first.input.frames.length);
    expect(bright.thr).toHaveLength(first.input.frames.length);
    expect(bright.mean_v).toHaveLength(first.input.frames.length);
    expect(s.sessions()).toBe(2);
    expect(s.of("started")).toHaveLength(2);
    expect(s.settings.torch).toBe(true);
    expect(s.of("camera-end")).toHaveLength(0);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
    expect(s.lastTorch()).toBe(false);
  });

  it("camera-level lines reach the page once, though every attempt's journal starts with them", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 60, reason: null, reset: true }] });
    await s.advance(2.5);
    expect(s.sessions()).toBe(2);
    const toPage = s.of("log").filter((m) => m.entry.text.startsWith("camera:"));
    expect(toPage).toHaveLength(1);
    const inRecording = (s.recording(0).platform_log as { text: string }[]).filter((e) => e.text.startsWith("camera:"));
    expect(inRecording).toHaveLength(1);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
    const second = (s.recording(1).platform_log as { text: string }[]).filter((e) => e.text.startsWith("camera:"));
    expect(second).toHaveLength(1);
  });

  it("a slow torch-on is no watchdog: the frame loop waits for the constraint, the session runs", async () => {
    const s = start(Number.POSITIVE_INFINITY, { torchDelayMs: 1500 });
    await s.advance(6);
    expect(s.of("camera-end")).toHaveLength(0);
    expect(s.sessions()).toBe(1);
    expect(s.settings.torch).toBe(true);
    s.state.delayMs = 0;
    s.control()?.stop("user");
    await s.advance(3);
    await s.running;
    expect(s.log()).toMatch(/torch on \(session\): ok, 1500 ms/);
  });

  it("the journal gets the page notes (before and during the session), the torch timing and the end", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 30, reason: null }] });
    await s.advance(0.01); // the camera is set up, the first frame not there yet
    s.control()?.note("page", "tap: measure");
    await s.advance(0.5);
    s.control()?.note("page", "visibility: visible");
    await s.advance(2);
    await s.running;
    const log = s.recording().platform_log as { kind: string; text: string }[];
    expect(log.filter((e) => e.kind === "page").map((e) => e.text)).toEqual(["tap: measure", "visibility: visible"]);
    const text = log.map((e) => e.text).join("\n");
    expect(text).toMatch(/torch on \(session\): ok/);
    expect(text).toMatch(/torch off \(session ended\): ok/);
    expect(text).toMatch(/end: session ended/);
  });

  it("a failing core cleanup still turns the torch off, stops the track and tells the page", async () => {
    const s = start(Number.POSITIVE_INFINITY, { freeThrows: true });
    await s.advance(1);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
    expect(s.of("done")).toHaveLength(1);
    expect(s.of("camera-end")).toHaveLength(1);
    expect(s.trackStop).toHaveBeenCalled();
    expect(s.lastTorch()).toBe(false);
  });
});
