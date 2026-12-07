// The measurement screen (design §4.5): setup once (camera, phone model), then one screen with the state, the live
// pulse, the clean time out of 18 s, the wave, the hint and the result. The worker owns the core; this thread owns
// the camera permission, the preview, the accelerometer, the wake lock, storage and the screen.

import "./style.css";
import { cameraSupported, describeError, listCameras, openCamera, preferredCamera, stopStream } from "./app/camera";
import { MotionSource } from "./app/motion";
import { guessModel, loadPrefs, type Prefs, savePrefs } from "./app/prefs";
import { saveRecording } from "./app/save";
import { getRecording, listSessions, putSession } from "./app/store";
import type { CoreUpdate, SessionResult } from "./core/codes";
import type { Recording, SessionConfig } from "./session/recording";
import { DebugPanel } from "./ui/debug-panel";
import { byId, h, paintGrid } from "./ui/dom";
import { DOCTOR_TEXT, HINT_TEXT, MODELS, resultLine, resultView, STATE_TEXT } from "./ui/texts";
import { WaveView } from "./ui/wave";
import type { FromWorker, ToWorker } from "./worker/protocol";

type Phase = "loading" | "idle" | "running" | "done";

const pageErrors: string[] = [];
window.addEventListener("error", (e) => pageErrors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) => pageErrors.push(String(e.reason)));

const ui = {
  fatal: byId("fatal"),
  setup: byId("setup"),
  allow: byId<HTMLButtonElement>("allow"),
  camera: byId<HTMLSelectElement>("camera"),
  model: byId<HTMLSelectElement>("model"),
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
const motion = new MotionSource((g) => {
  if (phase === "running" && !replaying) send({ type: "accel", g });
});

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
/** Set by Stop or by hiding the page while the camera is still being opened (no worker session yet). */
let startCancelled = false;
let cameraLabels: string[] = [];

const screenId = `${screen.width}x${screen.height}@${window.devicePixelRatio}`;

function announce(text: string): void {
  ui.announce.textContent = text;
}

function setPhase(p: Phase): void {
  phase = p;
  const running = p === "running";
  ui.start.hidden = running || p === "done";
  ui.start.disabled = !coreReady || !prefs || p === "loading";
  ui.stop.hidden = !running;
  ui.settings.disabled = running;
  ui.replayFile.disabled = running;
  ui.instruction.hidden = running || p === "done";
  ui.result.hidden = p !== "done";
  for (const b of ui.sessionList.querySelectorAll("button")) b.disabled = running;
}

function showCameraLine(): void {
  const model = MODELS.find((m) => m.id === prefs?.model)?.label ?? prefs?.model ?? "—";
  ui.cameraLine.textContent = prefs ? `Камера: ${prefs.cameraLabel ?? "задняя"} · телефон: ${model}` : "";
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
    lastState = u.state;
    ui.state.textContent = STATE_TEXT[u.state];
    announce(STATE_TEXT[u.state]);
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

function fillModels(): void {
  ui.model.replaceChildren(...MODELS.map((m) => new Option(m.label, m.id)));
  ui.model.value = prefs?.model ?? guessModel();
}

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
  motion.request();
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
  fillModels();
  ui.setup.hidden = false;
  ui.measure.hidden = true;
  ui.setupDone.disabled = ui.camera.options.length === 0;
  ui.setup.scrollIntoView({ block: "start" });
}

function closeSetup(): void {
  const opt = ui.camera.selectedOptions[0];
  prefs = { cameraId: opt?.value ?? null, cameraLabel: opt?.text ?? null, model: ui.model.value };
  savePrefs(prefs);
  stopSetupPreview();
  ui.setup.hidden = true;
  ui.measure.hidden = false;
  showCameraLine();
  setPhase(phase === "loading" ? "loading" : "idle");
}

// ----- measurement -----

function onStart(): void {
  motion.request();
  void startMeasurement();
}

async function requestWakeLock(): Promise<void> {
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

async function startMeasurement(): Promise<void> {
  if (phase === "running" || !prefs) return;
  replaying = false;
  startCancelled = false;
  resetStage();
  debug.reset();
  motion.reset();
  setPhase("running");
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
    await releaseCapture();
    setPhase("idle");
    ui.state.textContent = STATE_TEXT.IDLE;
    ui.hint.textContent = (e as Error).name === "AbortError" ? "" : describeError(e);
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
  const config: SessionConfig = { model_id: prefs.model, mode: "web_floating", wb_locked: false, linear_rgb: false };
  const meta = {
    user_agent: navigator.userAgent,
    screen: screenId,
    model: prefs.model,
    camera_label: track.label,
    camera_choice: prefs.cameraLabel,
    cameras: cameraLabels,
    wake_lock: wakeLockState,
    motion_permission: motion.permission,
    app: import.meta.env.MODE,
  };
  debug.showCamera({ camera: track.label, settings: track.getSettings() });
  if (startCancelled) {
    track.stop();
    await releaseCapture();
    setPhase("idle");
    resetStage();
    return;
  }
  try {
    send({ type: "camera", track, config, meta }, [track]);
  } catch (e) {
    track.stop();
    await releaseCapture();
    setPhase("idle");
    ui.hint.textContent = `Браузер не передал камеру в воркер: ${(e as Error).message}`;
  }
}

async function startReplay(name: string, text: string): Promise<void> {
  if (phase === "running") return;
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

async function onDone(result: SessionResult | null, recording: Recording): Promise<void> {
  await releaseCapture();
  recording.errors_page = pageErrors.splice(0);
  const id = `${recording.created}-${Math.random().toString(36).slice(2, 7)}`;
  current = { id, recording };
  showResult(result);
  if (result) debug.showResult(result);
  setPhase("done");
  if (recording.source !== "app") return;
  try {
    await putSession(id, recording);
  } catch (e) {
    ui.saveStatus.textContent = `Запись не сохранилась на телефоне (${(e as Error).name}) — сохраните её файлом.`;
  }
  await renderSessions();
}

async function onSave(): Promise<void> {
  if (!current) return;
  const num = (el: HTMLInputElement) => (Number.isFinite(el.valueAsNumber) ? el.valueAsNumber : null);
  current.recording.reference = {
    device: "Apple Watch",
    start_bpm: num(ui.refStart),
    end_bpm: num(ui.refEnd),
    condition: ui.refCond.value,
  };
  if (current.recording.source === "app") putSession(current.id, current.recording).catch(() => {});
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
      const label = `${when} · ${m.source === "replay" ? "проигрыш" : "замер"} · ${resultLine(m.result)}`;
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
      break;
    case "fatal":
      ui.fatal.hidden = false;
      ui.fatal.textContent = `Ядро не загрузилось: ${m.message}`;
      break;
    case "started":
      announce(m.source === "camera" ? "Замер начался" : `Проигрывание ${m.name}`);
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
      if (phase === "running") void releaseCapture().then(() => setPhase("idle"));
      break;
  }
};
worker.onerror = (e) => {
  ui.fatal.hidden = false;
  ui.fatal.textContent = `Ошибка воркера: ${e.message}`;
  if (phase === "running") void releaseCapture().then(() => setPhase("idle"));
};

// ----- wiring -----

document.addEventListener("visibilitychange", () => {
  if (document.hidden && phase === "running") {
    startCancelled = true;
    send({ type: "stop", reason: "hidden" });
    previewTrack?.stop();
  }
});

ui.allow.onclick = () => void onAllow();
ui.camera.onchange = () => void startSetupPreview();
ui.setupDone.onclick = closeSetup;
ui.settings.onclick = openSetup;
ui.start.onclick = onStart;
ui.stop.onclick = () => {
  startCancelled = true;
  send({ type: "stop", reason: "user" });
};
ui.save.onclick = () => void onSave();
ui.again.onclick = () => {
  setPhase("idle");
  resetStage();
  if (!replaying) onStart();
};
ui.debugToggle.onclick = () => ui.debugToggle.setAttribute("aria-expanded", String(debug.toggle()));
ui.replayFile.onchange = async () => {
  const file = ui.replayFile.files?.[0];
  if (!file) return;
  ui.replayFile.value = "";
  await startReplay(file.name, await file.text());
};

fillModels();
showCameraLine();
resetStage();
setPhase("loading");
void renderSessions();
if (!cameraSupported()) {
  ui.hint.textContent = "Камера в этом браузере недоступна — можно только проиграть файл записи.";
} else if (!prefs) {
  openSetup();
}
