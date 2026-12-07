// The worker owns everything that talks to the core (design §4.3, D6): one thread, one clock. A camera session reads
// frames through MediaStreamTrackProcessor on the transferred track (`camera-session.ts`); the same session code
// replays a recording file without a camera (design §6.2).

/// <reference lib="webworker" />

import initCore, { core_version, PpgCore } from "../../vendor/ppg-core/ppg_wasm.js";
import wasmUrl from "../../vendor/ppg-core/ppg_wasm_bg.wasm?url";
import type { DebugSnapshot } from "../core/codes";
import { roundFeature } from "../platform/features";
import { parseRecording, type SessionConfig } from "../session/recording";
import { replayRecording } from "../session/replay";
import { type CoreApi, SessionRunner } from "../session/runner";
import { type CameraHost, runCamera } from "./camera-session";
import { LiveSession } from "./live-session";
import type { FromWorker, StopReason, ToWorker } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

/** No devicemotion sample this long: the accelerometer is unknown (NaN). */
const ACCEL_STALE_MS = 500;

const post = (m: FromWorker): void => self.postMessage(m);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let version = "";
let accelG = Number.NaN;
let accelWall = Number.NEGATIVE_INFINITY;
/** The running session: where stop requests go (its LiveSession is null while a camera session is set up). */
let active: { stop(reason: StopReason): void; session: LiveSession | null } | null = null;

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

const cameraHost: CameraHost = {
  post,
  newSession: (config) => newSession(config, true),
  openReader: (track) => {
    if (typeof MediaStreamTrackProcessor === "undefined") throw new Error("MediaStreamTrackProcessor is missing");
    return new MediaStreamTrackProcessor({ track }).readable.getReader();
  },
  accel: () => (performance.now() - accelWall < ACCEL_STALE_MS ? roundFeature(accelG) : Number.NaN),
  setStop: (stop, session) => {
    if (stop) active = { stop, session };
    else if (active?.session === session) active = null;
  },
};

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
  active = {
    stop: (reason) => {
      stopped = reason;
    },
    session,
  };
  post({ type: "started", source: "replay", name });
  const how = rec.emulated ? "emulated platform" : "recorded events";
  session.note("platform", `replay ${name}: ${rec.frames.length} frames, ${how}`, null);
  const startWall = performance.now();
  const t0 = rec.frames[0].t_s;
  let featuresStart = 0;
  try {
    const end = await replayRecording(
      rec,
      {
        get ended() {
          return runner.ended;
        },
        get lastFrameT() {
          return runner.lastFrameT;
        },
        frame: (f) => session.frame(f, performance.now() - featuresStart),
        event: (type, value) => runner.event(type, value),
        eventAt: (tS, type, value) => runner.eventAt(tS, type, value),
      },
      {
        pace: async (tS, i) => {
          if (speed > 0) {
            const wait = ((tS - t0) / speed) * 1000 - (performance.now() - startWall);
            if (wait > 4) await sleep(wait);
          } else if (i % 60 === 0) {
            await sleep(0);
          }
          featuresStart = performance.now();
        },
        stopped: () => stopped !== null,
      },
    );
    session.note("platform", `end: ${end}${stopped ? ` (${stopped})` : ""}`);
  } catch (e) {
    session.note("error", `${(e as Error).name}: ${(e as Error).message}`);
    try {
      if (!runner.ended && runner.lastFrameT !== null) runner.event("INTERRUPTED");
    } catch {
      // the core is broken; finish() records it
    }
  }
  try {
    session.finish("replay", { created, replay_of: name, emulated_source: rec.emulated, speed });
  } finally {
    core.free();
    if (active?.session === session) active = null;
  }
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
      accelWall = performance.now();
      break;
    case "stop":
      active?.stop(m.reason);
      break;
    case "camera":
      if (busy()) {
        m.track.stop();
        break;
      }
      void runCamera(cameraHost, m.track, m.config, { ...m.meta, core: version }).catch((e) => {
        m.track.stop();
        active = null;
        post({ type: "error", message: `camera session: ${(e as Error).message}` });
      });
      break;
    case "replay":
      if (busy()) break;
      void runReplay(m.name, m.text, m.speed).catch((e) => {
        active = null;
        post({ type: "error", message: (e as Error).message });
      });
      break;
  }
};

self.addEventListener("error", (e) => active?.session?.note("error", `worker: ${e.message}`));
self.addEventListener("unhandledrejection", (e) => active?.session?.note("error", `worker: ${String(e.reason)}`));

initCore({ module_or_path: wasmUrl })
  .then(() => {
    version = core_version();
    post({ type: "ready", version });
  })
  .catch((e) => post({ type: "fatal", message: `core did not load: ${(e as Error).message}` }));
