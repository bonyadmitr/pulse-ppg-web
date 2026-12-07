// The worker owns everything that talks to the core (design §4.3, D6): one thread, one clock. Camera frames come
// through MediaStreamTrackProcessor on the transferred track; the torch, white balance and the watchdog live on that
// track too. The same session code replays a recording file without a camera (design §6.2).

/// <reference lib="webworker" />

import initCore, { core_version, PpgCore } from "../../vendor/ppg-core/ppg_wasm.js";
import wasmUrl from "../../vendor/ppg-core/ppg_wasm_bg.wasm?url";
import type { DebugSnapshot, EventName } from "../core/codes";
import { DropCounter } from "../platform/drops";
import { type FrameDesc, gridFeatures, isSupportedFormat, yuvConversion } from "../platform/features";
import { frameGrid, parseRecording, type SessionConfig } from "../session/recording";
import { type CoreApi, SessionRunner } from "../session/runner";
import { LiveSession } from "./live-session";
import type { FromWorker, StopReason, ToWorker } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

/** Watchdog (A6): no frame for 1 s → torch off, INTERRUPTED. */
const WATCHDOG_S = 1;
/** No first frame this long after start: the camera does not deliver. */
const FIRST_FRAME_S = 3;
/** Torch at most 60 s by the system clock (spec §4.12, A6). */
const TORCH_MAX_S = 60;
const TORCH_CHECK_S = 1;
const WATCH_TICK_MS = 250;

const post = (m: FromWorker): void => self.postMessage(m);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let version = "";
let accelG = Number.NaN;
let active: Active | null = null;

interface Active {
  session: LiveSession;
  stop(reason: StopReason): void;
}

function newSession(config: SessionConfig, answerSettle: boolean): { core: PpgCore; session: LiveSession } {
  const core = new PpgCore();
  let session: LiveSession | null = null;
  const runner = new SessionRunner(core as CoreApi, config, {
    answerSettle,
    onEvent: (e) => session?.onEvent(e.type, e.value, e.t_s),
  });
  session = new LiveSession(runner, post, () => JSON.parse(core.debug()) as DebugSnapshot);
  return { core, session };
}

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

async function runCamera(track: MediaStreamTrack, config: SessionConfig, meta: Record<string, unknown>) {
  const created = new Date().toISOString();
  const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
    torch?: boolean;
    whiteBalanceMode?: string[];
  };
  const wb = caps.whiteBalanceMode?.includes("manual") ? await apply(track, { whiteBalanceMode: "manual" }) : "absent";
  const torch = caps.torch === true ? await apply(track, { torch: true }) : "absent";
  const { core, session } = newSession({ ...config, wb_locked: wb === "ok" }, true);
  const runner = session.runner;
  const drops = new DropCounter();
  const info: Record<string, unknown> = {
    ...meta,
    created,
    capabilities: caps,
    wb_manual: wb,
    torch,
  };
  accelG = Number.NaN;
  post({ type: "started", source: "camera", name: String(meta.camera_label ?? "") });
  session.note("platform", `white balance manual: ${wb}; torch: ${torch}`, null);

  let torchKept = torch === "ok";
  const startWall = performance.now();
  let torchWall = torchKept ? startWall : null;
  let lastFrameWall: number | null = null;
  let lastTorchCheck = startWall;
  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  let finished = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const torchOff = async (why: string) => {
    if (torchWall === null && !torchKept) return;
    torchKept = false;
    torchWall = null;
    session.note("platform", `torch off (${why}): ${await apply(track, { torch: false })}`);
  };

  const finish = async (why: string) => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    if (!runner.ended) runner.event("INTERRUPTED");
    session.note("platform", `end: ${why}`);
    await torchOff(why);
    info.settings_end = track.getSettings();
    session.finish("app", info);
    reader?.cancel().catch(() => {});
    track.stop();
    core.free();
    if (active?.session === session) active = null;
  };

  if (torch !== "ok") runner.event("TORCH_UNAVAILABLE");

  timer = setInterval(() => {
    const now = performance.now();
    if (lastFrameWall === null && now - startWall > FIRST_FRAME_S * 1000) {
      session.note("error", "camera delivered no frame");
      void finish("no frames");
    } else if (lastFrameWall !== null && now - lastFrameWall > WATCHDOG_S * 1000) {
      void finish("watchdog: no frame for 1 s");
    } else if (torchWall !== null && now - torchWall > TORCH_MAX_S * 1000) {
      void finish("torch limit 60 s");
    } else if (torchKept && now - lastTorchCheck >= TORCH_CHECK_S * 1000) {
      lastTorchCheck = now;
      if (!torchOn(track)) {
        void apply(track, { torch: true }).then((r) => {
          if (finished || !torchKept) return;
          session.note("platform", `torch went off, re-enabled: ${r}`);
          if (r === "ok") runner.event("TORCH_LEVEL_CHANGED", 1);
        });
      }
    }
  }, WATCH_TICK_MS);

  active = { session, stop: (reason) => void finish(reason === "hidden" ? "page hidden" : "stopped by user") };

  try {
    if (typeof MediaStreamTrackProcessor === "undefined") throw new Error("MediaStreamTrackProcessor is missing");
    reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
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
        if (!desc || d.format !== desc.format || d.width !== desc.width || d.height !== desc.height) {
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
      if (finished) break;
      lastFrameWall = performance.now();
      const u = session.frame(
        {
          tS,
          grid,
          dropped: drops.push(tS),
          accel: accelG,
          torch: torchOn(track) ? 1 : 0,
          lensId: 0,
        },
        lastFrameWall - t0,
      );
      if (u.command.type === "TORCH_OFF") await torchOff("core command");
      if (runner.ended) break;
    }
    await finish(runner.ended ? "session ended" : "camera stream ended");
  } catch (e) {
    session.note("error", `${(e as Error).name}: ${(e as Error).message}`);
    await finish("error");
  }
}

async function runReplay(name: string, text: string, speed: number) {
  const created = new Date().toISOString();
  const rec = parseRecording(text);
  const config: SessionConfig = {
    model_id: "replay",
    mode: "web_floating",
    wb_locked: true,
    linear_rgb: false,
    ...rec.config,
  };
  const { core, session } = newSession(config, rec.emulated);
  const runner = session.runner;
  let stopped: StopReason | null = null;
  active = { session, stop: (reason) => (stopped = reason) };
  post({ type: "started", source: "replay", name });
  session.note(
    "platform",
    `replay ${name}: ${rec.frames.length} frames, ${rec.emulated ? "emulated platform" : "recorded events"}`,
    null,
  );
  const grid = new Float64Array(80);
  const startWall = performance.now();
  const t0 = rec.frames[0].t_s;
  let ei = 0;
  try {
    for (let i = 0; i < rec.frames.length && !runner.ended; i++) {
      const f = rec.frames[i];
      if (rec.emulated) {
        const prev = runner.lastFrameT;
        if (prev !== null && f.t_s - prev > WATCHDOG_S) {
          session.note("platform", "watchdog: gap in the recording");
          break;
        }
        while (ei < rec.events.length && rec.events[ei].t_s <= f.t_s) {
          const e = rec.events[ei++];
          runner.eventAt(e.t_s, e.type as EventName, e.value);
        }
      } else {
        while (ei < rec.events.length && rec.events[ei].before_frame === i) {
          const e = rec.events[ei++];
          runner.eventAt(e.t_s, e.type as EventName, e.value);
        }
      }
      if (speed > 0) {
        const wait = ((f.t_s - t0) / speed) * 1000 - (performance.now() - startWall);
        if (wait > 4) await sleep(wait);
      } else if (i % 60 === 0) {
        await sleep(0);
      }
      if (stopped) break;
      const tc = performance.now();
      frameGrid(f, grid);
      session.frame(
        {
          tS: f.t_s,
          grid,
          dropped: f.dropped_since_prev,
          accel: f.accel_hp_g ?? Number.NaN,
          torch: f.torch_level ?? Number.NaN,
          lensId: f.lens_id,
        },
        performance.now() - tc,
      );
    }
    if (!rec.emulated && !stopped) {
      for (; ei < rec.events.length && !runner.ended; ei++) {
        const e = rec.events[ei];
        runner.eventAt(e.t_s, e.type as EventName, e.value);
      }
    }
    if (!runner.ended) runner.event("INTERRUPTED");
    session.note("platform", `end: ${stopped ? `stopped (${stopped})` : "end of recording"}`);
  } catch (e) {
    session.note("error", `${(e as Error).name}: ${(e as Error).message}`);
    if (!runner.ended && runner.lastFrameT !== null) runner.event("INTERRUPTED");
  }
  session.finish("replay", { created, replay_of: name, emulated_source: rec.emulated, speed });
  core.free();
  if (active?.session === session) active = null;
}

function busy(): boolean {
  if (!active) return false;
  post({ type: "error", message: "a session is already running" });
  return true;
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "accel":
      accelG = m.g;
      break;
    case "stop":
      active?.stop(m.reason);
      break;
    case "camera":
      if (busy()) {
        m.track.stop();
        break;
      }
      void runCamera(m.track, m.config, { ...m.meta, core: version });
      break;
    case "replay":
      if (busy()) break;
      void runReplay(m.name, m.text, m.speed).catch((e) => post({ type: "error", message: (e as Error).message }));
      break;
  }
};

self.addEventListener("error", (e) => active?.session.note("error", `worker: ${e.message}`));
self.addEventListener("unhandledrejection", (e) => active?.session.note("error", `worker: ${String(e.reason)}`));

initCore({ module_or_path: wasmUrl })
  .then(() => {
    version = core_version();
    post({ type: "ready", version });
  })
  .catch((e) => post({ type: "fatal", message: `core did not load: ${(e as Error).message}` }));
