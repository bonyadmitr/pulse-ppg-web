// The camera in the worker (design §4.3, A6, D23): one transferred track, read through MediaStreamTrackProcessor
// until the page stops it, and on it measurements one after another, each a fresh core session. Between them the
// camera waits for the finger without any tap:
//   session  — frames go into the core (torch on, white balance, the torch kept on, the torch limit);
//   arming   — after a result: torch on, waits until the finger has left (the core's colour rule), then starts the
//              next session, whose core waits for the finger; ARM_MAX_S without that → dormant;
//   dormant  — after 20 s without a finger: torch off, starts when the lens was seen uncovered and is then covered;
//              `startNow` (a tap) starts at once from either.
// A measurement the core resets (finger gone > 2 s: MEASURING → WAITING_FINGER) ends there and a new session starts
// at once with its own budget: the rest of the old 45 s budget rarely reaches 18 s of clean signal.
// The watchdog (no frame 1 s), a stop or a torch that cannot work end the camera. The host (worker.ts) gives the
// core and the frame reader, so the safety logic runs in tests with a fake track and fake timers.

import type { SessionResult } from "../core/codes";
import { type Contact, contact, coveredWithoutTorch, fingerLike } from "../platform/contact";
import { DropCounter } from "../platform/drops";
import { type FrameDesc, gridFeatures, isSupportedFormat, yuvConversion } from "../platform/features";
import type { SessionConfig } from "../session/recording";
import type { SessionEnd } from "../session/runner";
import type { LiveSession } from "./live-session";
import type { FromWorker, StopReason, WatchMode } from "./protocol";

export const WATCHDOG_S = 1;
/** No first frame this long after start: the camera does not deliver. */
export const FIRST_FRAME_S = 3;
/** Torch at most 60 s per session (spec §4.12, A6), counted from its first frame as the core's budget is. */
export const TORCH_MAX_S = 60;
/** The torch goes on just before the first frame. */
export const TORCH_GRACE_S = 1;
export const TORCH_CHECK_S = 1;
/** The torch stays off this long although re-enabled (heat): TORCH_UNAVAILABLE. */
export const TORCH_GIVE_UP_S = 3;
/** A finished camera does not wait longer for the torch-off constraint (the track stop follows). */
export const TORCH_OFF_WAIT_MS = 500;
export const WATCH_TICK_MS = 250;
/** After a result the torch stays on at most this long waiting for the finger to leave. */
export const ARM_MAX_S = 10;
/** Finger gone (arming) this long of frame time before the next session starts: the core's debounce. */
export const FINGER_GONE_S = 0.3;
/** Lens uncovered, then covered (dormant) this long of frame time. */
export const COVER_HOLD_S = 0.5;
const GRID_S = 0.2;

/** Failures after which the camera keeps watching for the next finger; others (torch, interruption) end it. */
const WATCH_AFTER: ReadonlySet<string> = new Set(["low_quality", "no_pulse", "partial_cover", "motion", "low_fps"]);

export interface CameraControl {
  stop(reason: StopReason): void;
  /** A tap: start a measurement now (no effect while one runs). */
  startNow(): void;
}

export interface CameraHost {
  post(m: FromWorker): void;
  newSession(config: SessionConfig): { core: { free(): void }; session: LiveSession };
  openReader(track: MediaStreamTrack): ReadableStreamDefaultReader<VideoFrame>;
  /** The camera's controls (null when it has ended) and its running session (null between sessions). */
  setControl(control: CameraControl | null, session: LiveSession | null): void;
}

/** What follows a session: watching with the torch on (finger must leave first), watching dark, or the end. */
export function nextAfter(result: SessionResult | null): WatchMode | "end" {
  if (!result) return "end";
  if (result.status === "completed") return "arming";
  const reason = result.failure_reason ?? "";
  if (reason === "no_finger") return "dormant";
  return WATCH_AFTER.has(reason) ? "arming" : "end";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function apply(track: MediaStreamTrack, c: Record<string, unknown>): Promise<string> {
  try {
    await track.applyConstraints({ advanced: [c as MediaTrackConstraintSet] });
    return "ok";
  } catch (e) {
    return `error: ${(e as Error).name}: ${(e as Error).message}`;
  }
}

const torchOn = (track: MediaStreamTrack): boolean =>
  (track.getSettings() as MediaTrackSettings & { torch?: boolean }).torch === true;

function frameDesc(frame: VideoFrame): FrameDesc {
  const rect = frame.visibleRect;
  return {
    format: frame.format ?? "unknown",
    width: rect?.width ?? frame.codedWidth,
    height: rect?.height ?? frame.codedHeight,
    matrix: frame.colorSpace?.matrix ?? null,
    fullRange: frame.colorSpace?.fullRange ?? null,
  };
}

interface Current {
  core: { free(): void };
  /** Dropped frames counted from this session's first frame (design §4.4: platform state per measurement). */
  drops: DropCounter;
  session: LiveSession;
  info: Record<string, unknown>;
  firstFrameWall: number | null;
  lastTorchCheck: number;
  torchOffSince: number | null;
  ending: boolean;
  /** The core has been in MEASURING. */
  measured: boolean;
}

/** Waiting between sessions: since when (frame time) and the cover history of dormant. */
interface Watch {
  mode: WatchMode;
  sinceT: number | null;
  /** Arming: finger absent since; dormant: covered since. */
  holdSince: number | null;
  /** Dormant: the lens was seen uncovered for COVER_HOLD_S. */
  uncovered: boolean;
  uncoveredSince: number | null;
}

export async function runCamera(
  host: CameraHost,
  track: MediaStreamTrack,
  config: SessionConfig,
  meta: Record<string, unknown>,
): Promise<void> {
  let earlyStop: StopReason | null = null;
  host.setControl(
    {
      stop: (reason) => {
        earlyStop = reason;
      },
      startNow: () => {},
    },
    null,
  );
  const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
    torch?: boolean;
    whiteBalanceMode?: string[];
  };
  let wb = caps.whiteBalanceMode?.includes("manual") ? await apply(track, { whiteBalanceMode: "manual" }) : "absent";
  const wbMode = (track.getSettings() as MediaTrackSettings & { whiteBalanceMode?: string }).whiteBalanceMode;
  if (wb === "ok" && wbMode !== "manual") wb = `not applied (${wbMode ?? "?"})`;
  const hasTorch = caps.torch === true;

  let cur: Current | null = null;
  let watch: Watch | null = null;
  let wantSession = true;
  /** A session is being set up (torch constraint pending): taps meanwhile change nothing. */
  let starting = false;
  /** Camera-level notes (frame format...) that every session's recording gets at its start. */
  const cameraNotes: string[] = [];
  let ended = false;
  let torchKept = false;
  let torchResult = hasTorch ? "not set" : "absent";
  const startWall = performance.now();
  let lastFrameWall: number | null = null;
  let lastGridT = Number.NEGATIVE_INFINITY;
  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const note = (text: string, camera = false) => {
    if (camera) cameraNotes.push(text);
    if (cur) cur.session.note("platform", text);
    else host.post({ type: "log", entry: { t: null, kind: "platform", text } });
  };

  const setTorch = async (on: boolean, why: string): Promise<void> => {
    if (!hasTorch || torchKept === on) return;
    torchKept = on;
    const r = await apply(track, { torch: on });
    if (on) torchResult = r;
    note(`torch ${on ? "on" : "off"} (${why}): ${r}`);
  };

  const enterWatch = (mode: WatchMode) => {
    watch = { mode, sinceT: null, holdSince: null, uncovered: false, uncoveredSince: null };
    host.post({ type: "watch", mode });
  };

  /** Ends the running session (idempotent) and returns its end; the caller decides what follows. */
  const endSession = async (why: string): Promise<SessionEnd | null> => {
    const s = cur;
    if (!s || s.ending) return null;
    s.ending = true;
    const runner = s.session.runner;
    try {
      if (!runner.ended && runner.lastFrameT !== null) runner.event("INTERRUPTED");
    } catch (e) {
      s.session.note("error", `core: ${(e as Error).message}`);
    }
    s.session.note("platform", `end: ${why}`);
    try {
      s.info.settings_end = track.getSettings();
    } catch {
      // the track is already gone
    }
    try {
      return s.session.finish("app", s.info);
    } finally {
      s.core.free();
      cur = null;
      host.setControl(control, null);
    }
  };

  /** Ends the camera whatever throws: session ended, torch off and the track stopped; the page is told. */
  const shutdown = async (why: string): Promise<void> => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    const off = setTorch(false, why);
    await endSession(why);
    await Promise.race([off, sleep(TORCH_OFF_WAIT_MS)]);
    reader?.cancel().catch(() => {});
    track.stop();
    host.setControl(null, null);
    host.post({ type: "camera-end", reason: why });
  };

  const afterSession = async (end: SessionEnd | null): Promise<void> => {
    const next = nextAfter(end?.result ?? null);
    if (next === "end") {
      await shutdown(`session ended (${end?.result?.failure_reason ?? "no result"})`);
      return;
    }
    if (next === "dormant") void setTorch(false, "no finger");
    enterWatch(next);
  };

  const beginSession = async (): Promise<void> => {
    starting = true;
    watch = null;
    try {
      if (hasTorch) await setTorch(true, "session");
    } finally {
      starting = false;
      wantSession = false;
    }
    if (ended) return;
    const { core, session } = host.newSession({ ...config, wb_locked: wb === "ok" });
    const info: Record<string, unknown> = {
      ...meta,
      created: new Date().toISOString(),
      capabilities: caps,
      wb_manual: wb,
      torch: torchResult,
      settings: track.getSettings(),
    };
    cur = {
      core,
      session,
      drops: new DropCounter(),
      info,
      firstFrameWall: null,
      lastTorchCheck: performance.now(),
      torchOffSince: null,
      ending: false,
      measured: false,
    };
    host.setControl(control, session);
    host.post({ type: "started", source: "camera", name: String(meta.camera_label ?? "") });
    for (const text of cameraNotes) session.note("platform", text, null);
    session.note("platform", `white balance manual: ${wb}; torch: ${torchResult}`, null);
    if (torchResult !== "ok") session.runner.event("TORCH_UNAVAILABLE");
  };

  /** Between sessions: decides from the frame's contact when the next session starts. */
  const watchFrame = async (tS: number, c: Contact): Promise<void> => {
    const w = watch;
    if (!w) return;
    w.sinceT ??= tS;
    if (w.mode === "arming") {
      if (fingerLike(c)) w.holdSince = null;
      else w.holdSince ??= tS;
      if (w.holdSince !== null && tS - w.holdSince >= FINGER_GONE_S) {
        await beginSession();
      } else if (tS - w.sinceT >= ARM_MAX_S) {
        void setTorch(false, "finger stays");
        enterWatch("dormant");
      }
      return;
    }
    if (tS - w.sinceT < COVER_HOLD_S) return; // the frame settles after the torch went off
    if (coveredWithoutTorch(c)) {
      w.uncoveredSince = null;
      w.holdSince ??= tS;
      if (w.uncovered && tS - w.holdSince >= COVER_HOLD_S) await beginSession();
    } else {
      w.holdSince = null;
      w.uncoveredSince ??= tS;
      if (tS - w.uncoveredSince >= COVER_HOLD_S) w.uncovered = true;
    }
  };

  const keepTorch = async (s: Current, now: number) => {
    if (torchOn(track)) {
      s.torchOffSince = null;
      return;
    }
    s.torchOffSince ??= now;
    const r = await apply(track, { torch: true });
    if (cur !== s || s.ending || !torchKept) return;
    const runner = s.session.runner;
    if (torchOn(track)) {
      s.session.note("platform", "torch went off, re-enabled");
      s.torchOffSince = null;
      runner.event("TORCH_LEVEL_CHANGED", 1);
    } else if (performance.now() - s.torchOffSince >= TORCH_GIVE_UP_S * 1000) {
      s.session.note("platform", `torch stays off (${r})`);
      torchKept = false;
      runner.event("TORCH_UNAVAILABLE");
    }
  };

  const control: CameraControl = {
    stop: (reason) => void shutdown(reason === "hidden" ? "page hidden" : "stopped by user"),
    startNow: () => {
      if (!cur && !starting) wantSession = true;
    },
  };
  host.setControl(control, null);
  if (earlyStop) control.stop(earlyStop);
  if (ended) return;

  timer = setInterval(() => {
    const now = performance.now();
    if (lastFrameWall === null && now - startWall > FIRST_FRAME_S * 1000) {
      note("camera delivered no frame");
      void shutdown("no frames");
    } else if (lastFrameWall !== null && now - lastFrameWall > (starting ? TORCH_GIVE_UP_S : WATCHDOG_S) * 1000) {
      // While the torch constraint is pending the frame loop waits for it: no frame is no camera fault yet.
      void shutdown("watchdog: no frame for 1 s");
    } else if (cur && cur.firstFrameWall !== null && now - cur.firstFrameWall > (TORCH_MAX_S + TORCH_GRACE_S) * 1000) {
      void shutdown("torch limit 60 s");
    } else if (cur && !cur.ending && torchKept && now - cur.lastTorchCheck >= TORCH_CHECK_S * 1000) {
      cur.lastTorchCheck = now;
      void keepTorch(cur, now);
    }
  }, WATCH_TICK_MS);

  try {
    reader = host.openReader(track);
    let buf = new Uint8Array(0);
    let desc: FrameDesc | null = null;
    let info: Record<string, unknown> = {};
    while (!ended) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) break;
      if (ended) {
        frame.close();
        break;
      }
      const t0 = performance.now();
      let grid: Float64Array;
      const tS = frame.timestamp / 1e6;
      try {
        const d = frameDesc(frame);
        if (!desc || (Object.keys(d) as (keyof FrameDesc)[]).some((k) => d[k] !== desc?.[k])) {
          if (!isSupportedFormat(d.format)) throw new Error(`frame format ${d.format} is not supported`);
          desc = d;
          const conv = yuvConversion(d.matrix, d.fullRange);
          info = {
            video_frame: {
              ...d,
              conversion: { matrix: conv.matrix, full_range: conv.fullRange, assumed: conv.assumed },
            },
          };
          note(`frame ${d.format} ${d.width}x${d.height} ${d.matrix ?? "?"} full=${d.fullRange}`, true);
        }
        const size = frame.allocationSize();
        if (buf.length < size) buf = new Uint8Array(size);
        const layout = await frame.copyTo(buf);
        grid = gridFeatures(buf, layout, desc);
      } finally {
        frame.close();
      }
      if (ended) break;
      lastFrameWall = performance.now();
      if (!cur && wantSession) await beginSession();
      const s = cur as Current | null;
      if (s?.session.runner.ended) {
        // ended before this frame (an event: torch unavailable at start)
        const end = await endSession("session ended");
        if (!ended) await afterSession(end);
        continue;
      }
      if (s && !s.ending) {
        Object.assign(s.info, info);
        s.firstFrameWall ??= lastFrameWall;
        const runner = s.session.runner;
        const u = s.session.frame(
          { tS, grid, dropped: s.drops.push(tS), accel: Number.NaN, torch: torchOn(track) ? 1 : 0, lensId: 0 },
          lastFrameWall - t0,
        );
        s.measured ||= u.state === "MEASURING";
        if (runner.ended) {
          const end = await endSession("session ended");
          if (!ended) await afterSession(end);
        } else if (s.measured && u.state === "WAITING_FINGER") {
          s.info.restart = "finger gone > 2 s";
          host.post({ type: "restart" });
          await endSession("finger gone > 2 s: a new attempt");
          if (!ended) await beginSession();
        } else if (u.command.type === "TORCH_OFF") {
          void setTorch(false, "core command");
        }
        continue;
      }
      if (tS - lastGridT >= GRID_S) {
        lastGridT = tS;
        host.post({ type: "grid", grid: Array.from(grid.subarray(0, 48)) });
      }
      await watchFrame(tS, contact(grid));
    }
    await shutdown("camera stream ended");
  } catch (e) {
    note(`${(e as Error).name}: ${(e as Error).message}`);
    await shutdown("error");
  }
}
