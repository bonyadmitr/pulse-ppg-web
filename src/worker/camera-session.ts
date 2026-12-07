// One camera session in the worker (design §4.3, A6): frames from the transferred track into the core; white
// balance and the torch on that track; the watchdog (no frame 1 s → torch off, INTERRUPTED), the torch limit, the
// torch kept on once a second. The host (worker.ts) gives the core, the frame reader and the accelerometer, so the
// safety logic runs in tests with a fake track and fake timers.

import { DropCounter } from "../platform/drops";
import { type FrameDesc, gridFeatures, isSupportedFormat, yuvConversion } from "../platform/features";
import type { SessionConfig } from "../session/recording";
import type { LiveSession } from "./live-session";
import type { FromWorker, StopReason } from "./protocol";

export const WATCHDOG_S = 1;
/** No first frame this long after start: the camera does not deliver. */
export const FIRST_FRAME_S = 3;
/** Torch at most 60 s (spec §4.12, A6), counted from the first frame as the core's budget is. */
export const TORCH_MAX_S = 60;
/** The torch goes on just before the first frame. */
export const TORCH_GRACE_S = 1;
export const TORCH_CHECK_S = 1;
/** The torch stays off this long although re-enabled (heat): TORCH_UNAVAILABLE. */
export const TORCH_GIVE_UP_S = 3;
/** A finished session does not wait longer for the torch-off constraint (the track stop follows). */
export const TORCH_OFF_WAIT_MS = 500;
export const WATCH_TICK_MS = 250;

export interface CameraHost {
  post(m: FromWorker): void;
  newSession(config: SessionConfig): { core: { free(): void }; session: LiveSession };
  openReader(track: MediaStreamTrack): ReadableStreamDefaultReader<VideoFrame>;
  /** Latest accelerometer value in g, rounded; NaN when unknown or stale. */
  accel(): number;
  /** Where stop requests (Stop, page hidden) go; null when the session is over. */
  setStop(stop: ((reason: StopReason) => void) | null, session: LiveSession | null): void;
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

export async function runCamera(
  host: CameraHost,
  track: MediaStreamTrack,
  config: SessionConfig,
  meta: Record<string, unknown>,
): Promise<void> {
  const created = new Date().toISOString();
  let stopRequested: StopReason | null = null;
  host.setStop((reason) => {
    stopRequested = reason;
  }, null);
  const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
    torch?: boolean;
    whiteBalanceMode?: string[];
  };
  let wb = caps.whiteBalanceMode?.includes("manual") ? await apply(track, { whiteBalanceMode: "manual" }) : "absent";
  const wbMode = (track.getSettings() as MediaTrackSettings & { whiteBalanceMode?: string }).whiteBalanceMode;
  if (wb === "ok" && wbMode !== "manual") wb = `not applied (${wbMode ?? "?"})`;
  const torch = caps.torch === true ? await apply(track, { torch: true }) : "absent";
  const { core, session } = host.newSession({ ...config, wb_locked: wb === "ok" });
  const runner = session.runner;
  const drops = new DropCounter();
  const info: Record<string, unknown> = { ...meta, created, capabilities: caps, wb_manual: wb, torch };
  host.post({ type: "started", source: "camera", name: String(meta.camera_label ?? "") });
  session.note("platform", `white balance manual: ${wb}; torch: ${torch}`, null);

  let torchKept = torch === "ok";
  const startWall = performance.now();
  let firstFrameWall: number | null = null;
  let lastFrameWall: number | null = null;
  let lastTorchCheck = startWall;
  let torchOffSince: number | null = null;
  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  let finished = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const torchOff = (why: string): Promise<void> => {
    if (!torchKept) return Promise.resolve();
    torchKept = false;
    return apply(track, { torch: false }).then((r) => session.note("platform", `torch off (${why}): ${r}`));
  };

  /** Ends the session whatever throws: torch off and the track stopped first, the page always gets an answer. */
  const finish = async (why: string) => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    const off = torchOff(why);
    try {
      if (!runner.ended && runner.lastFrameT !== null) runner.event("INTERRUPTED");
    } catch (e) {
      session.note("error", `core: ${(e as Error).message}`);
    }
    session.note("platform", `end: ${why}`);
    await Promise.race([off, sleep(TORCH_OFF_WAIT_MS)]);
    try {
      info.settings_end = track.getSettings();
    } catch {
      // the track is already gone
    }
    reader?.cancel().catch(() => {});
    track.stop();
    try {
      session.finish("app", info);
    } finally {
      core.free();
      host.setStop(null, session);
    }
  };

  if (torch !== "ok") runner.event("TORCH_UNAVAILABLE");

  const keepTorch = async (now: number) => {
    if (torchOn(track)) {
      torchOffSince = null;
      return;
    }
    torchOffSince ??= now;
    const r = await apply(track, { torch: true });
    if (finished || !torchKept) return;
    if (torchOn(track)) {
      session.note("platform", "torch went off, re-enabled");
      torchOffSince = null;
      runner.event("TORCH_LEVEL_CHANGED", 1);
    } else if (performance.now() - torchOffSince >= TORCH_GIVE_UP_S * 1000) {
      session.note("platform", `torch stays off (${r})`);
      torchKept = false;
      runner.event("TORCH_UNAVAILABLE");
    }
  };

  timer = setInterval(() => {
    const now = performance.now();
    if (lastFrameWall === null && now - startWall > FIRST_FRAME_S * 1000) {
      session.note("error", "camera delivered no frame");
      void finish("no frames");
    } else if (lastFrameWall !== null && now - lastFrameWall > WATCHDOG_S * 1000) {
      void finish("watchdog: no frame for 1 s");
    } else if (firstFrameWall !== null && now - firstFrameWall > (TORCH_MAX_S + TORCH_GRACE_S) * 1000) {
      void finish("torch limit 60 s");
    } else if (torchKept && now - lastTorchCheck >= TORCH_CHECK_S * 1000) {
      lastTorchCheck = now;
      void keepTorch(now);
    }
  }, WATCH_TICK_MS);

  const stop = (reason: StopReason) => void finish(reason === "hidden" ? "page hidden" : "stopped by user");
  host.setStop(stop, session);
  if (stopRequested) stop(stopRequested);

  try {
    reader = host.openReader(track);
    let buf = new Uint8Array(0);
    let desc: FrameDesc | null = null;
    while (!finished) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) break;
      if (finished) {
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
          info.video_frame = {
            ...d,
            conversion: { matrix: conv.matrix, full_range: conv.fullRange, assumed: conv.assumed },
          };
          info.settings = track.getSettings();
          session.note("platform", `frame ${d.format} ${d.width}x${d.height} ${d.matrix ?? "?"} full=${d.fullRange}`);
        }
        const size = frame.allocationSize();
        if (buf.length < size) buf = new Uint8Array(size);
        const layout = await frame.copyTo(buf);
        grid = gridFeatures(buf, layout, desc);
      } finally {
        frame.close();
      }
      if (finished || runner.ended) break;
      lastFrameWall = performance.now();
      firstFrameWall ??= lastFrameWall;
      const u = session.frame(
        { tS, grid, dropped: drops.push(tS), accel: host.accel(), torch: torchOn(track) ? 1 : 0, lensId: 0 },
        lastFrameWall - t0,
      );
      if (u.command.type === "TORCH_OFF") void torchOff("core command");
      if (runner.ended) break;
    }
    await finish(runner.ended ? "session ended" : "camera stream ended");
  } catch (e) {
    session.note("error", `${(e as Error).name}: ${(e as Error).message}`);
    await finish("error");
  }
}
