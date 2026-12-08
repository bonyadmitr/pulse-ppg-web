// One measurement on one camera (design §4.3, A6, D30): the page opens the camera on a tap and transfers the track;
// the worker reads it through MediaStreamTrackProcessor into a core session (torch on, white balance, the torch kept
// on, the torch limit) and ends the camera — torch off, track stopped — as soon as the session ends. A measurement the
// core resets (finger gone > 2 s: MEASURING → WAITING_FINGER) is followed at once by a new session on the same camera
// with its own budget: the rest of the old 45 s budget rarely reaches 18 s of clean signal (D29). The watchdog (no
// frame 1 s), a stop or a broken frame end the camera too. The host (worker.ts) gives the core and the frame reader,
// so the safety logic runs in tests with a fake track and fake timers.

import { BRIGHT_STEP_PX, type BrightSample, BrightShare } from "../platform/bright-share";
import { DropCounter } from "../platform/drops";
import { type FrameDesc, gridFeatures, isSupportedFormat, roundFeature, yuvConversion } from "../platform/features";
import type { SessionConfig } from "../session/recording";
import type { SessionEnd } from "../session/runner";
import type { LiveSession } from "./live-session";
import type { FromWorker, LogKind, StopReason } from "./protocol";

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
/** Wall-clock gaps between frames longer than this go into the journal (debugging stalls). */
export const FRAME_GAP_LOG_MS = 150;

export interface CameraControl {
  stop(reason: StopReason): void;
  /** A note from the page (visibility, wake lock, taps) for the journal of the recording. */
  note(kind: LogKind, text: string): void;
}

export interface CameraHost {
  post(m: FromWorker): void;
  newSession(config: SessionConfig): { core: { free(): void }; session: LiveSession };
  openReader(track: MediaStreamTrack): ReadableStreamDefaultReader<VideoFrame>;
  /** The camera's controls (null when it has ended) and its running session (null before the first frame). */
  setControl(control: CameraControl | null, session: LiveSession | null): void;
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

/** The bright-share signal of the frames of `input.frames`, index for index (diagnostics; the core never sees it). */
interface BrightSeries {
  step_px: number;
  share: number[];
  thr: number[];
  mean_v: number[];
}

interface Current {
  core: { free(): void };
  bright: BrightSeries;
  session: LiveSession;
  /** Dropped frames counted from this session's first frame (design §4.4: platform state per measurement). */
  drops: DropCounter;
  info: Record<string, unknown>;
  firstFrameWall: number | null;
  lastTorchCheck: number;
  torchOffSince: number | null;
  ending: boolean;
  /** The core has been in MEASURING. */
  measured: boolean;
}

export async function runCamera(
  host: CameraHost,
  track: MediaStreamTrack,
  config: SessionConfig,
  meta: Record<string, unknown>,
): Promise<void> {
  let earlyStop: StopReason | null = null;
  /** Journal entries that arrive before the first session: every session's journal starts with them. */
  const cameraNotes: { kind: LogKind; text: string }[] = [];
  host.setControl(
    {
      stop: (reason) => {
        earlyStop = reason;
      },
      note: (kind, text) => cameraNotes.push({ kind, text }),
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
  let ended = false;
  /** A session is being set up (torch constraint pending). */
  let starting = false;
  let torchKept = false;
  let torchResult = hasTorch ? "not set" : "absent";
  const startWall = performance.now();
  let lastFrameWall: number | null = null;
  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  /** Into the running session's journal; with none (before the first frame, between attempts) also into the notes
   *  every following session starts with. */
  const note = (text: string, kind: LogKind = "platform", camera = false) => {
    if (camera || !cur) cameraNotes.push({ kind, text });
    if (cur) cur.session.note(kind, text);
    else host.post({ type: "log", entry: { t: null, kind, text } });
  };
  note(
    `camera: ${String(meta.camera_label ?? "?")}; white balance manual: ${wb}; torch capability: ${hasTorch}`,
    "platform",
    true,
  );

  const setTorch = async (on: boolean, why: string): Promise<void> => {
    if (!hasTorch || torchKept === on) return;
    torchKept = on;
    const t0 = performance.now();
    const r = await apply(track, { torch: on });
    if (on) torchResult = r;
    note(`torch ${on ? "on" : "off"} (${why}): ${r}, ${Math.round(performance.now() - t0)} ms`);
  };

  /** Ends the running session (idempotent) and returns its end. */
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
      cur = null;
      host.setControl(control, null);
      try {
        s.core.free();
      } catch (e) {
        note(`core free: ${(e as Error).message}`, "error");
      }
    }
  };

  /** Ends the camera whatever throws: session ended, torch off and the track stopped; the page is told. */
  const shutdown = async (why: string): Promise<void> => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    try {
      // the torch first, so that its answer is still in the session's journal
      await Promise.race([setTorch(false, why), sleep(TORCH_OFF_WAIT_MS)]);
      await endSession(why);
    } finally {
      reader?.cancel().catch(() => {});
      track.stop();
      host.setControl(null, null);
      host.post({ type: "camera-end", reason: why });
    }
  };

  const beginSession = async (): Promise<void> => {
    starting = true;
    try {
      if (hasTorch) await setTorch(true, "session");
    } finally {
      starting = false;
    }
    if (ended) return;
    const { core, session } = host.newSession({ ...config, wb_locked: wb === "ok" });
    const bright: BrightSeries = { step_px: BRIGHT_STEP_PX, share: [], thr: [], mean_v: [] };
    const info: Record<string, unknown> = {
      ...meta,
      bright_share: bright,
      created: new Date().toISOString(),
      capabilities: caps,
      wb_manual: wb,
      torch: torchResult,
      settings: track.getSettings(),
    };
    cur = {
      core,
      bright,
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
    for (const n of cameraNotes) session.note(n.kind, n.text, null, false); // the page has them already
    session.note("platform", `attempt start; torch ${torchResult}, on: ${torchOn(track)}`, null);
    if (torchResult !== "ok") session.runner.event("TORCH_UNAVAILABLE");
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
    note: (kind, text) => note(text, kind),
  };
  host.setControl(control, null);
  if (earlyStop) control.stop(earlyStop);
  if (ended) return;
  for (const type of ["mute", "unmute", "ended"]) {
    track.addEventListener?.(type, () => note(`track ${type}; readyState ${track.readyState}`));
  }

  timer = setInterval(() => {
    const now = performance.now();
    if (lastFrameWall === null && now - startWall > FIRST_FRAME_S * 1000) {
      note("camera delivered no frame", "error");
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
    const brightShare = new BrightShare();
    let desc: FrameDesc | null = null;
    let info: Record<string, unknown> = {};
    let why = "camera stream ended";
    while (!ended) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) break;
      if (ended) {
        frame.close();
        break;
      }
      const t0 = performance.now();
      let grid: Float64Array;
      let bright: BrightSample;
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
          note(`frame ${d.format} ${d.width}x${d.height} ${d.matrix ?? "?"} full=${d.fullRange}`, "platform", true);
        }
        const size = frame.allocationSize();
        if (buf.length < size) buf = new Uint8Array(size);
        const layout = await frame.copyTo(buf);
        grid = gridFeatures(buf, layout, desc);
        bright = brightShare.push(buf, layout, desc);
      } finally {
        frame.close();
      }
      if (ended) break;
      const wall = performance.now();
      if (lastFrameWall !== null && wall - lastFrameWall > FRAME_GAP_LOG_MS) {
        note(`frame gap ${Math.round(wall - lastFrameWall)} ms (wall clock)`);
      }
      lastFrameWall = wall;
      if (!cur) await beginSession();
      const s = cur as Current | null;
      if (!s || s.ending) continue;
      const runner = s.session.runner;
      if (runner.ended) {
        // ended before this frame (an event: torch unavailable at start)
        why = "session ended";
        break;
      }
      Object.assign(s.info, info);
      s.firstFrameWall ??= lastFrameWall;
      s.bright.share.push(roundFeature(bright.share));
      s.bright.thr.push(bright.thr);
      s.bright.mean_v.push(roundFeature(bright.meanV));
      const u = s.session.frame(
        { tS, grid, dropped: s.drops.push(tS), accel: Number.NaN, torch: torchOn(track) ? 1 : 0, lensId: 0 },
        lastFrameWall - t0,
      );
      s.measured ||= u.state === "MEASURING";
      if (runner.ended) {
        why = "session ended";
        break;
      }
      if (s.measured && u.state === "WAITING_FINGER") {
        s.info.restart = "finger gone > 2 s";
        host.post({ type: "restart" });
        await endSession("finger gone > 2 s: a new attempt");
        if (!ended) await beginSession();
      } else if (u.command.type === "TORCH_OFF") {
        void setTorch(false, "core command");
      }
    }
    await shutdown(why);
  } catch (e) {
    note(`${(e as Error).name}: ${(e as Error).message}`, "error");
    await shutdown("error");
  }
}
