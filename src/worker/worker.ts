// The worker owns everything that talks to the core (design §4.3, D6): one thread, one clock. The camera reads frames
// through MediaStreamTrackProcessor on the transferred track (`camera-session.ts`). Recordings are replayed outside
// the app: `core/ppg-replay` (D32).

/// <reference lib="webworker" />

import initCore, { core_version, PpgCore } from "../../vendor/ppg-core/ppg_wasm.js";
import wasmUrl from "../../vendor/ppg-core/ppg_wasm_bg.wasm?url";
import type { SessionConfig } from "../session/recording";
import { type CoreApi, SessionRunner } from "../session/runner";
import { type CameraControl, type CameraHost, runCamera } from "./camera-session";
import { LiveSession } from "./live-session";
import type { FromWorker, StopReason, ToWorker } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

const post = (m: FromWorker): void => self.postMessage(m);

let version = "";
/** The running camera: where stop requests and page notes go; its LiveSession is null between attempts. */
let active: { stop(reason: StopReason): void; note?: CameraControl["note"]; session: LiveSession | null } | null = null;

function newSession(config: SessionConfig): { core: PpgCore; session: LiveSession } {
  const core = new PpgCore();
  let session: LiveSession | null = null;
  const runner = new SessionRunner(core as CoreApi, config, {
    answerSettle: true,
    onEvent: (e) => session?.onEvent(e.type, e.value, e.t_s),
  });
  session = new LiveSession(runner, post);
  return { core, session };
}

const cameraHost: CameraHost = {
  post,
  newSession,
  openReader: (track) => {
    if (typeof MediaStreamTrackProcessor === "undefined") throw new Error("MediaStreamTrackProcessor is missing");
    return new MediaStreamTrackProcessor({ track }).readable.getReader();
  },
  setControl: (control: CameraControl | null, session) => {
    active = control ? { stop: control.stop, note: control.note, session } : null;
  },
};

function busy(): boolean {
  if (!active) return false;
  post({ type: "error", message: "a session is already running" });
  return true;
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "note":
      active?.note?.(m.kind, m.text);
      break;
    case "stop":
      active?.stop(m.reason);
      break;
    case "load-core":
      void loadCore();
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
  }
};

self.addEventListener("error", (e) => active?.session?.note("error", `worker: ${e.message}`));
self.addEventListener("unhandledrejection", (e) => active?.session?.note("error", `worker: ${String(e.reason)}`));

/** The core's .wasm fails to load when Safari suspends the page while it loads (opened or restored in the background,
 *  the phone locked: «Load failed» in the journal). Retried with a growing pause up to 8 s, and at once when the page
 *  asks (it came back on screen), until it loads (D43). */
let coreLoaded = false;
let coreLoading = false;
let coreAttempt = 0;

async function loadCore(): Promise<void> {
  if (coreLoaded || coreLoading) return;
  coreLoading = true;
  coreAttempt += 1;
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  try {
    await initCore({ module_or_path: wasmUrl });
    coreLoaded = true;
    version = core_version();
    post({ type: "ready", version, attempt: coreAttempt, ms: ms() });
  } catch (e) {
    post({ type: "core-retry", message: `core did not load: ${(e as Error).message}`, attempt: coreAttempt, ms: ms() });
    setTimeout(() => void loadCore(), Math.min(8000, 1000 * 2 ** (coreAttempt - 1)));
  } finally {
    coreLoading = false;
  }
}

void loadCore();
