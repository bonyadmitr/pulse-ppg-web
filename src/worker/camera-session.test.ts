// The camera in the worker on a fake track, a fake frame reader and fake timers: the safety logic (A6: watchdog,
// torch limit, torch kept on, stop) and the measurements one after another without taps (D23). The core is a stand-in
// whose sessions end when a test says so, so every other end comes from the platform.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionConfig } from "../session/recording";
import { type CoreApi, SessionRunner } from "../session/runner";
import { ARM_MAX_S, type CameraControl, type CameraHost, nextAfter, runCamera, TORCH_MAX_S } from "./camera-session";
import { LiveSession } from "./live-session";
import type { FromWorker } from "./protocol";

const CONFIG: SessionConfig = { model_id: "test", mode: "web_floating", wb_locked: false, linear_rgb: false };
const SIDE = 16;

type Rgb = [number, number, number];
const FINGER: Rgb = [200, 25, 20];
const ROOM: Rgb = [120, 120, 120];
const DARK: Rgb = [5, 3, 3];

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

function start(seconds: number, opts: { fps?: number; plan?: Plan } = {}) {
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
      session = new LiveSession(
        runner,
        (m) => posts.push(m),
        () => {
          throw new Error("no debug");
        },
      );
      return { core: { free: () => {} }, session };
    },
    openReader: () => fakeReader(fps, seconds, () => scene.rgb),
    setControl: (c) => {
      control = c;
    },
  };
  const t = fakeTrack();
  const running = runCamera(host, t.track, CONFIG, {});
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

describe("measurements without taps (D23)", () => {
  it("after a result the torch stays on and the next session waits until the finger has left", async () => {
    const s = start(Number.POSITIVE_INFINITY, {
      plan: [
        { frames: 60, reason: null },
        { frames: 30, reason: null },
      ],
    });
    await s.advance(3);
    expect(s.of("done")).toHaveLength(1);
    expect(s.of("watch").map((m) => m.mode)).toEqual(["arming"]);
    expect(s.settings.torch).toBe(true);
    await s.advance(3);
    expect(s.sessions()).toBe(1); // the finger is still on
    s.scene.rgb = ROOM;
    await s.advance(0.5);
    expect(s.sessions()).toBe(2);
    expect(s.of("started")).toHaveLength(2);
    s.scene.rgb = FINGER;
    await s.advance(1.5);
    expect(s.of("done")).toHaveLength(2);
    expect(s.recording(1).input.frames.length).toBeGreaterThanOrEqual(30);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
  });

  it("a finger left on after a result: the torch goes off after ARM_MAX_S and the camera waits dark", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 30, reason: null }] });
    await s.advance(1.5 + ARM_MAX_S + 0.5);
    expect(s.of("watch").map((m) => m.mode)).toEqual(["arming", "dormant"]);
    expect(s.settings.torch).toBe(false);
    expect(s.sessions()).toBe(1);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
  });

  it("no finger: dark, then a cover after the lens was seen uncovered starts a session with the torch", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 30, reason: "no_finger" }, {}] as Plan });
    s.scene.rgb = DARK;
    await s.advance(2);
    expect(s.of("watch").map((m) => m.mode)).toEqual(["dormant"]);
    expect(s.settings.torch).toBe(false);
    await s.advance(3);
    expect(s.sessions()).toBe(1); // dark from the start (phone on a table, dark room): no torch blinking
    s.scene.rgb = ROOM;
    await s.advance(1);
    expect(s.sessions()).toBe(1);
    s.scene.rgb = DARK;
    await s.advance(1);
    expect(s.sessions()).toBe(2);
    expect(s.settings.torch).toBe(true);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
    expect(s.lastTorch()).toBe(false);
  });

  it("a tap starts a session at once while waiting dark", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 30, reason: "no_finger" }] });
    s.scene.rgb = DARK;
    await s.advance(3);
    expect(s.sessions()).toBe(1);
    s.control()?.startNow();
    await s.advance(0.2);
    expect(s.sessions()).toBe(2);
    expect(s.settings.torch).toBe(true);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
  });

  it("a double tap starts one session; when it ends without a finger the camera stays dark", async () => {
    const s = start(Number.POSITIVE_INFINITY, {
      plan: [
        { frames: 30, reason: "no_finger" },
        { frames: 30, reason: "no_finger" },
      ],
    });
    s.scene.rgb = DARK;
    await s.advance(3);
    s.state.delayMs = 300; // the torch constraint takes a while: a second tap lands while it is pending
    s.control()?.startNow();
    await s.advance(0.15);
    s.control()?.startNow();
    await s.advance(2);
    expect(s.sessions()).toBe(2);
    expect(s.of("done")).toHaveLength(2);
    await s.advance(5);
    expect(s.sessions()).toBe(2);
    expect(s.settings.torch).toBe(false);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
  });

  it("a slow torch-on is no watchdog: the session starts, the camera stays", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 30, reason: "no_finger" }] });
    s.scene.rgb = DARK;
    await s.advance(3);
    s.state.delayMs = 1500; // the frame loop waits this long for the torch constraint
    s.control()?.startNow();
    await s.advance(3);
    expect(s.of("camera-end")).toHaveLength(0);
    expect(s.sessions()).toBe(2);
    s.control()?.stop("user");
    await s.advance(3);
    await s.running;
  });

  it("a core reset (finger gone > 2 s) ends the attempt and starts a new session with its own budget", async () => {
    const s = start(Number.POSITIVE_INFINITY, { plan: [{ frames: 60, reason: null, reset: true }] });
    await s.advance(2.5);
    expect(s.of("restart")).toHaveLength(1);
    expect(s.of("done")).toHaveLength(1);
    expect(s.recording(0).restart).toBe("finger gone > 2 s");
    expect(s.sessions()).toBe(2);
    expect(s.of("started")).toHaveLength(2);
    expect(s.settings.torch).toBe(true);
    expect(s.of("camera-end")).toHaveLength(0);
    s.control()?.stop("user");
    await s.advance(1);
    await s.running;
  });

  it("which result keeps the camera watching", () => {
    const r = (status: string, failure_reason: string | null) => ({ status, failure_reason }) as never;
    expect(nextAfter(r("completed", null))).toBe("arming");
    expect(nextAfter(r("failed", "low_quality"))).toBe("arming");
    expect(nextAfter(r("failed", "no_finger"))).toBe("dormant");
    expect(nextAfter(r("failed", "torch_unavailable"))).toBe("end");
    expect(nextAfter(r("failed", "interrupted"))).toBe("end");
    expect(nextAfter(null)).toBe("end");
  });
});
