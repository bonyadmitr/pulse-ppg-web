// The measurement screen (design §4.5): setup once (the camera), then one screen with the state, the live
// pulse, the clean time out of 18 s, the wave, the hint and the result. The worker owns the core; this thread owns
// the camera permission, the preview, the wake lock, storage and the screen. D23: no taps — the camera opens with
// the page, a measurement starts by the finger, and after a result the next one waits for the next finger.

import "./style.css";
import { cameraSupported, describeError, listCameras, openCamera, preferredCamera, stopStream } from "./app/camera";
import { loadPrefs, type Prefs, savePrefs } from "./app/prefs";
import { saveRecording } from "./app/save";
import { getRecording, listSessions, putSession } from "./app/store";
import type { CoreUpdate, SessionResult } from "./core/codes";
import type { Recording, SessionConfig } from "./session/recording";
import { DebugPanel } from "./ui/debug-panel";
import { byId, h, paintGrid } from "./ui/dom";
import {
  ARMING_TEXT,
  DOCTOR_TEXT,
  DORMANT_TEXT,
  HINT_TEXT,
  RESET_TEXT,
  RESTARTED_TEXT,
  resultLine,
  resultView,
  STATE_TEXT,
} from "./ui/texts";
import { WaveView } from "./ui/wave";
import type { FromWorker, ToWorker, WatchMode } from "./worker/protocol";

/** idle: camera off; watching: camera on between measurements (D23); running: a measurement or a replay. */
type Phase = "loading" | "idle" | "watching" | "running";

const pageErrors: string[] = [];
window.addEventListener("error", (e) => pageErrors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) => pageErrors.push(String(e.reason)));

const ui = {
  fatal: byId("fatal"),
  setup: byId("setup"),
  allow: byId<HTMLButtonElement>("allow"),
  camera: byId<HTMLSelectElement>("camera"),
  setupVideo: byId<HTMLVideoElement>("setup-video"),
  setupDone: byId<HTMLButtonElement>("setup-done"),
  setupError: byId("setup-error"),
  measure: byId("measure"),
  state: byId("state"),
  heart: byId("heart"),
  bpm: byId("bpm"),
  progress: byId("progress"),
  progressBar: byId("progress-bar"),
  clean: byId("clean"),
  elapsed: byId("elapsed"),
  hint: byId("hint"),
  instruction: byId("instruction"),
  liveView: byId("live-view"),
  liveVideo: byId<HTMLVideoElement>("live-video"),
  liveGrid: byId("live-grid"),
  start: byId<HTMLButtonElement>("start"),
  stop: byId<HTMLButtonElement>("stop"),
  result: byId("result"),
  rBpm: byId("r-bpm"),
  rUnit: byId("r-unit"),
  rQuality: byId("r-quality"),
  rNotes: byId("r-notes"),
  rDoctor: byId("r-doctor"),
  refStart: byId<HTMLInputElement>("ref-start"),
  refEnd: byId<HTMLInputElement>("ref-end"),
  refCond: byId<HTMLSelectElement>("ref-cond"),
  save: byId<HTMLButtonElement>("save"),
  again: byId<HTMLButtonElement>("again"),
  saveStatus: byId("save-status"),
  cameraLine: byId("camera-line"),
  settings: byId<HTMLButtonElement>("settings"),
  sessionList: byId<HTMLUListElement>("session-list"),
  replayFile: byId<HTMLInputElement>("replay-file"),
  replaySpeed: byId<HTMLSelectElement>("replay-speed"),
  debugToggle: byId<HTMLButtonElement>("debug-toggle"),
  version: byId("dbg-version"),
  announce: byId("announce"),
};

const wave = new WaveView(byId<HTMLCanvasElement>("wave"));
const debug = new DebugPanel();
const worker = new Worker(new URL("./worker/worker.ts", import.meta.url), { type: "module" });
const send = (m: ToWorker, transfer: Transferable[] = []) => worker.postMessage(m, transfer);

let phase: Phase = "loading";
let prefs: Prefs | null = loadPrefs();
let coreReady = false;
let setupStream: MediaStream | null = null;
let previewTrack: MediaStreamTrack | null = null;
let wakeLock: WakeLockSentinel | null = null;
let wakeLockState = "not requested";
let lastState: string | null = null;
let current: { id: string; recording: Recording } | null = null;
let replaying = false;
/** Set by Stop or by hiding the page while the camera is still being opened (no worker camera yet). */
let startCancelled = false;
/** The camera is opening or running in the worker. */
let cameraOn = false;
/** Stop was pressed: the camera does not reopen by itself until Start. */
let userStopped = false;
/** The last measurement was reset (finger gone > 2 s, D22): shown until the new attempt has clean time. */
let resetNotice = false;
/** The worker announced a reset: the next `done` is that measurement, the next `started` its new attempt. */
let restarting = false;
let cameraLabels: string[] = [];

const screenId = `${screen.width}x${screen.height}@${window.devicePixelRatio}`;

function announce(text: string): void {
  ui.announce.textContent = text;
}

function setPhase(p: Phase): void {
  phase = p;
  const running = p === "running";
  const busy = running || p === "watching";
  ui.start.hidden = running;
  ui.start.textContent = p === "watching" ? "Начать сейчас" : "Старт";
  ui.start.disabled = !coreReady || !prefs || p === "loading";
  ui.stop.hidden = !busy;
  ui.stop.textContent = running ? "Стоп" : "Выключить камеру";
  ui.settings.disabled = busy;
  ui.replayFile.disabled = busy;
  ui.instruction.hidden = running || !ui.result.hidden;
  for (const b of ui.sessionList.querySelectorAll("button")) b.disabled = busy;
}

function showCameraLine(): void {
  ui.cameraLine.textContent = prefs ? `Камера: ${prefs.cameraLabel ?? "задняя"}` : "";
}

function resetStage(): void {
  ui.state.textContent = STATE_TEXT.IDLE;
  ui.bpm.textContent = "—";
  ui.hint.textContent = "";
  ui.elapsed.textContent = "";
  ui.heart.classList.remove("on");
  showProgress(0, 18);
  wave.clear();
  ui.liveGrid.replaceChildren();
  lastState = null;
  resetNotice = false;
}

function showProgress(clean: number, target: number): void {
  const share = Math.max(0, Math.min(1, clean / target));
  ui.progressBar.style.width = `${(share * 100).toFixed(1)}%`;
  ui.progress.setAttribute("aria-valuenow", clean.toFixed(1));
  ui.progress.setAttribute("aria-valuemax", String(target));
  ui.clean.textContent = `${clean.toFixed(1).replace(".", ",")} / ${target} с чистого сигнала`;
}

function showUpdate(u: CoreUpdate, elapsed: number, beats: number): void {
  if (u.state !== lastState) {
    if (lastState === "MEASURING" && u.state === "WAITING_FINGER") resetNotice = true;
    lastState = u.state;
    if ((u.state === "SETTLING" || u.state === "MEASURING") && !ui.result.hidden) {
      ui.result.hidden = true;
      setPhase(phase);
    }
    const text = stateText(u.state);
    ui.state.textContent = text;
    announce(text);
  }
  if (resetNotice && u.state === "MEASURING" && u.cleanS > 0) {
    resetNotice = false;
    ui.state.textContent = STATE_TEXT.MEASURING;
  }
  ui.bpm.textContent = u.liveBpm > 0 ? String(u.liveBpm) : "—";
  ui.heart.classList.toggle("on", u.liveBpm > 0);
  ui.hint.textContent = HINT_TEXT[u.hint];
  ui.elapsed.textContent = `${elapsed.toFixed(0)} с`;
  if (Number.isFinite(u.cleanS)) showProgress(u.cleanS, u.targetS);
  if (beats > 0) {
    ui.heart.classList.add("beat");
    setTimeout(() => ui.heart.classList.remove("beat"), 140);
  }
}

function showResult(r: SessionResult | null): void {
  const v = resultView(r);
  const ok = r?.status === "completed";
  ui.result.classList.toggle("failed", !ok);
  ui.rBpm.textContent = v.headline;
  ui.rUnit.hidden = !ok;
  ui.rQuality.textContent = v.quality;
  ui.rQuality.className = `r-quality ${r?.quality ?? ""}`;
  ui.rNotes.replaceChildren(...v.notes.map((n) => h("p", {}, n)));
  ui.rDoctor.textContent = DOCTOR_TEXT;
  ui.refStart.value = "";
  ui.refEnd.value = "";
  ui.saveStatus.textContent = "";
  ui.state.textContent = STATE_TEXT[ok ? "COMPLETED" : "FAILED"];
  ui.hint.textContent = "";
  ui.bpm.textContent = "—";
  ui.heart.classList.remove("on");
  announce(ok ? `Пульс ${v.headline} ударов в минуту. ${v.quality}. ${v.notes.join(" ")}` : v.notes.join(" "));
}

function stateText(state: CoreUpdate["state"]): string {
  if (!resetNotice) return STATE_TEXT[state];
  return state === "SETTLING" || state === "MEASURING" ? RESTARTED_TEXT : RESET_TEXT;
}

function showWatch(mode: WatchMode, afterResult: boolean): void {
  ui.hint.textContent = mode === "arming" ? ARMING_TEXT : DORMANT_TEXT;
  if (!afterResult) ui.state.textContent = STATE_TEXT.WAITING_FINGER;
  ui.bpm.textContent = "—";
  ui.heart.classList.remove("on");
}

async function releaseCapture(): Promise<void> {
  previewTrack?.stop();
  previewTrack = null;
  ui.liveVideo.srcObject = null;
  ui.liveVideo.hidden = false;
  ui.liveView.hidden = true;
  try {
    await wakeLock?.release();
  } catch {
    // already released by the system
  }
  wakeLock = null;
}

// ----- setup -----

let setupPreviewCall = 0;

async function startSetupPreview(): Promise<void> {
  stopSetupPreview();
  const call = setupPreviewCall;
  try {
    const stream = await openCamera(ui.camera.value || null);
    if (call !== setupPreviewCall || ui.setup.hidden) {
      stopStream(stream);
      return;
    }
    setupStream = stream;
    ui.setupVideo.srcObject = stream;
    await ui.setupVideo.play();
  } catch (e) {
    ui.setupError.hidden = false;
    ui.setupError.textContent = describeError(e);
  }
}

/** Also cancels a preview still being opened. */
function stopSetupPreview(): void {
  setupPreviewCall++;
  stopStream(setupStream);
  setupStream = null;
  ui.setupVideo.srcObject = null;
}

async function onAllow(): Promise<void> {
  ui.setupError.hidden = true;
  ui.allow.disabled = true;
  try {
    const cams = await listCameras();
    cameraLabels = cams.map((c) => c.label);
    ui.camera.replaceChildren(...cams.map((c) => new Option(c.label, c.deviceId)));
    const pick = cams.find((c) => c.deviceId === prefs?.cameraId) ?? preferredCamera(cams) ?? cams[0];
    if (pick) ui.camera.value = pick.deviceId;
    ui.camera.disabled = cams.length === 0;
    ui.setupDone.disabled = cams.length === 0;
    await startSetupPreview();
  } catch (e) {
    ui.setupError.hidden = false;
    ui.setupError.textContent = describeError(e);
  } finally {
    ui.allow.disabled = false;
  }
}

function openSetup(): void {
  ui.setup.hidden = false;
  ui.measure.hidden = true;
  ui.setupDone.disabled = ui.camera.options.length === 0;
  ui.setup.scrollIntoView({ block: "start" });
}

function closeSetup(): void {
  const opt = ui.camera.selectedOptions[0];
  prefs = { cameraId: opt?.value ?? null, cameraLabel: opt?.text ?? null };
  savePrefs(prefs);
  stopSetupPreview();
  ui.setup.hidden = true;
  ui.measure.hidden = false;
  showCameraLine();
  if (phase === "loading" || phase === "idle") setPhase(phase);
  autoStart();
}

// ----- measurement -----

function onStart(): void {
  userStopped = false;
  void requestWakeLock();
  if (phase === "watching") send({ type: "start-now" });
  else void startCamera();
}

/** D23: the camera opens by itself once set up, the core is loaded and the page is visible. */
function autoStart(): void {
  const ready = phase === "idle" && prefs && coreReady && ui.setup.hidden;
  if (ready && !userStopped && !document.hidden && cameraSupported()) {
    void startCamera();
  }
}

async function requestWakeLock(): Promise<void> {
  if (wakeLock && !wakeLock.released) return;
  if (!("wakeLock" in navigator)) {
    wakeLockState = "absent";
    return;
  }
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLockState = "ok";
  } catch (e) {
    wakeLockState = `error: ${(e as Error).name}`;
  }
}

async function startCamera(): Promise<void> {
  if (cameraOn || phase === "running" || !prefs) return;
  cameraOn = true;
  replaying = false;
  startCancelled = false;
  resetStage();
  ui.result.hidden = true;
  debug.reset();
  setPhase("watching");
  ui.state.textContent = STATE_TEXT.PREPARING;
  await requestWakeLock();
  let stream: MediaStream;
  try {
    stream = await openCamera(prefs.cameraId);
    if (startCancelled) {
      stopStream(stream);
      throw new DOMException("stopped while opening the camera", "AbortError");
    }
  } catch (e) {
    cameraOn = false;
    await releaseCapture();
    setPhase("idle");
    ui.state.textContent = STATE_TEXT.IDLE;
    ui.hint.textContent = (e as Error).name === "AbortError" ? "" : `${describeError(e)} Нажмите «Старт».`;
    if ((e as Error).name === "AbortError") autoStart(); // hidden while opening and visible again
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (prefs.cameraLabel && track.label && track.label !== prefs.cameraLabel) {
    ui.hint.textContent = `Выбранная камера недоступна — снимает «${track.label}». Проверьте настройку.`;
  }
  if (cameraLabels.length === 0) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      cameraLabels = devices.filter((d) => d.kind === "videoinput").map((d) => d.label);
    } catch {
      // labels stay unknown in the recording
    }
  }
  previewTrack = track.clone();
  ui.liveVideo.srcObject = new MediaStream([previewTrack]);
  ui.liveView.hidden = false;
  ui.liveVideo.play().catch(() => {});
  const config: SessionConfig = {
    model_id: `web ${screenId}`,
    mode: "web_floating",
    wb_locked: false,
    linear_rgb: false,
  };
  const meta = {
    user_agent: navigator.userAgent,
    screen: screenId,
    camera_label: track.label,
    camera_choice: prefs.cameraLabel,
    cameras: cameraLabels,
    wake_lock: wakeLockState,
    app: import.meta.env.MODE,
  };
  debug.showCamera({ camera: track.label, settings: track.getSettings() });
  if (startCancelled) {
    track.stop();
    cameraOn = false;
    await releaseCapture();
    setPhase("idle");
    resetStage();
    autoStart();
    return;
  }
  try {
    send({ type: "camera", track, config, meta }, [track]);
  } catch (e) {
    track.stop();
    cameraOn = false;
    await releaseCapture();
    setPhase("idle");
    ui.hint.textContent = `Браузер не передал камеру в воркер: ${(e as Error).message}`;
  }
}

async function startReplay(name: string, text: string): Promise<void> {
  if (phase !== "idle" || cameraOn) return;
  stopSetupPreview();
  ui.setup.hidden = true;
  ui.measure.hidden = false;
  replaying = true;
  ui.liveVideo.hidden = true;
  resetStage();
  debug.reset();
  setPhase("running");
  send({ type: "replay", name, text, speed: Number(ui.replaySpeed.value) });
  ui.measure.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** The finger never reached the measurement: no_finger after 20 s, or stopped / hidden while waiting for it. */
function emptySession(result: SessionResult | null, recording: Recording): boolean {
  const reason = result?.failure_reason;
  if (recording.source !== "app" || (reason !== "no_finger" && reason !== "interrupted")) return false;
  return !recording.updates.some((u) => u.state === "SETTLING" || u.state === "MEASURING");
}

async function onDone(result: SessionResult | null, recording: Recording): Promise<void> {
  if (restarting) {
    // A measurement reset by the finger gone > 2 s: kept in the list, not shown as a result; a new attempt follows.
    restarting = false;
    recording.errors_page = pageErrors.splice(0);
    const id = `${recording.created}-${Math.random().toString(36).slice(2, 7)}`;
    putSession(id, recording)
      .then(renderSessions)
      .catch(() => {});
    return;
  }
  if (emptySession(result, recording)) {
    // Nothing to show or keep (D23); the camera keeps watching or has ended (its own message follows).
    if (cameraOn) setPhase("watching");
    return;
  }
  recording.errors_page = pageErrors.splice(0);
  const id = `${recording.created}-${Math.random().toString(36).slice(2, 7)}`;
  current = { id, recording };
  ui.result.hidden = false;
  showResult(result);
  if (result) debug.showResult(result);
  setPhase(recording.source === "app" && cameraOn ? "watching" : "idle");
  if (recording.source !== "app") return;
  try {
    await putSession(id, recording);
  } catch (e) {
    ui.saveStatus.textContent = `Запись не сохранилась на телефоне (${(e as Error).name}) — сохраните её файлом.`;
  }
  await renderSessions();
}

/** The watch readings go into the stored recording as they are typed: the next measurement may hide the card. */
function storeReference(): void {
  if (!current) return;
  const num = (el: HTMLInputElement) => (Number.isFinite(el.valueAsNumber) ? el.valueAsNumber : null);
  current.recording.reference = {
    device: "Apple Watch",
    start_bpm: num(ui.refStart),
    end_bpm: num(ui.refEnd),
    condition: ui.refCond.value,
  };
  if (current.recording.source === "app") putSession(current.id, current.recording).catch(() => {});
}

async function onSave(): Promise<void> {
  if (!current) return;
  storeReference();
  const how = await saveRecording(current.recording);
  ui.saveStatus.textContent = how === "cancelled" ? "" : "Файл записи передан.";
}

// ----- stored sessions -----

async function renderSessions(): Promise<void> {
  let list: Awaited<ReturnType<typeof listSessions>>;
  try {
    list = await listSessions();
  } catch {
    ui.sessionList.replaceChildren(h("li", {}, "Хранилище недоступно в этом режиме браузера."));
    return;
  }
  if (list.length === 0) {
    ui.sessionList.replaceChildren(h("li", {}, "Пока нет записей."));
    return;
  }
  ui.sessionList.replaceChildren(
    ...list.map((m) => {
      const when = new Date(m.created).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
      const save = h("button", { type: "button" }, "Сохранить");
      const play = h("button", { type: "button" }, "Проиграть");
      save.onclick = async () => {
        const rec = await getRecording(m.id);
        if (!rec) return;
        const how = await saveRecording(rec);
        if (how === "downloaded") save.textContent = "Скачано";
      };
      play.onclick = async () => {
        const rec = await getRecording(m.id);
        if (rec) await startReplay(`${m.source} ${m.created}`, JSON.stringify(rec));
      };
      const outcome = m.restart ? "сброс: палец убран" : resultLine(m.result);
      const label = `${when} · ${m.source === "replay" ? "проигрыш" : "замер"} · ${outcome}`;
      return h("li", {}, h("span", {}, label), play, save);
    }),
  );
  setPhase(phase);
}

// ----- worker -----

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "ready":
      coreReady = true;
      ui.version.textContent = m.version;
      setPhase(phase === "loading" ? "idle" : phase);
      autoStart();
      break;
    case "fatal":
      ui.fatal.hidden = false;
      ui.fatal.textContent = `Ядро не загрузилось: ${m.message}`;
      break;
    case "started":
      if (m.source === "camera") {
        // The last result stays on screen until the finger is on the camera again (showUpdate).
        const reset = resetNotice;
        resetStage();
        resetNotice = reset;
        if (reset) ui.state.textContent = RESET_TEXT;
        debug.reset();
        setPhase("running");
      }
      announce(m.source === "camera" ? "Замер начался" : `Проигрывание ${m.name}`);
      break;
    case "restart":
      restarting = true;
      resetNotice = true;
      ui.state.textContent = RESET_TEXT;
      break;
    case "watch":
      setPhase("watching");
      showWatch(m.mode, !ui.result.hidden);
      break;
    case "camera-end":
      cameraOn = false;
      void releaseCapture().then(() => {
        setPhase("idle");
        if (ui.result.hidden) {
          ui.state.textContent = STATE_TEXT.IDLE;
          ui.hint.textContent = "";
        }
        if (m.reason === "page hidden")
          autoStart(); // hidden and shown again before the camera had ended
        else if (m.reason !== "stopped by user" && ui.result.hidden) {
          ui.hint.textContent = `Камера выключилась (${m.reason}). Нажмите «Старт».`;
        }
      });
      break;
    case "tick":
      wave.push(m.waves);
      showUpdate(m.update, m.elapsed, m.beats);
      break;
    case "grid":
      paintGrid(ui.liveGrid, m.grid);
      if (ui.liveView.hidden && phase === "running") ui.liveView.hidden = false;
      break;
    case "debug":
      if (debug.open) debug.showSnapshot(m.snapshot, m.stats);
      break;
    case "log":
      debug.addLog(m.entry);
      break;
    case "done":
      void onDone(m.result, m.recording);
      break;
    case "error":
      ui.hint.textContent = m.message;
      if (phase !== "idle") {
        cameraOn = false;
        void releaseCapture().then(() => setPhase("idle"));
      }
      break;
  }
};
worker.onerror = (e) => {
  ui.fatal.hidden = false;
  ui.fatal.textContent = `Ошибка воркера: ${e.message}`;
  if (phase !== "idle") {
    cameraOn = false;
    void releaseCapture().then(() => setPhase("idle"));
  }
};

// ----- wiring -----

document.addEventListener("visibilitychange", () => {
  if (document.hidden && cameraOn) {
    startCancelled = true;
    send({ type: "stop", reason: "hidden" });
    previewTrack?.stop();
  } else if (!document.hidden) {
    autoStart();
  }
});
// Safari may refuse the wake lock without a tap: any tap while the camera is on asks again.
document.addEventListener("pointerdown", () => {
  if (cameraOn) void requestWakeLock();
});

ui.allow.onclick = () => void onAllow();
ui.camera.onchange = () => void startSetupPreview();
ui.setupDone.onclick = closeSetup;
ui.settings.onclick = openSetup;
ui.start.onclick = onStart;
ui.stop.onclick = () => {
  startCancelled = true;
  if (!replaying) userStopped = true;
  send({ type: "stop", reason: "user" });
};
ui.save.onclick = () => void onSave();
for (const el of [ui.refStart, ui.refEnd]) el.oninput = storeReference;
ui.refCond.onchange = storeReference;
ui.again.onclick = () => {
  if (replaying) return;
  ui.result.hidden = true;
  onStart();
};
ui.debugToggle.onclick = () => ui.debugToggle.setAttribute("aria-expanded", String(debug.toggle()));
ui.replayFile.onchange = async () => {
  const file = ui.replayFile.files?.[0];
  if (!file) return;
  ui.replayFile.value = "";
  await startReplay(file.name, await file.text());
};

showCameraLine();
resetStage();
setPhase("loading");
void renderSessions();
if (!cameraSupported()) {
  ui.hint.textContent = "Камера в этом браузере недоступна — можно только проиграть файл записи.";
} else if (!prefs) {
  openSetup();
}
