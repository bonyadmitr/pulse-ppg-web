// The page (design §4.5, D30): one screen at a time — setup once (the camera), home with «Измерить», the measurement
// alone on the screen (the dial: the camera's light, the clean-signal ring, the pulse; the wave; the hint), then the
// result with the previous measurements. The camera opens on the tap and closes with the result. The worker owns the
// core; this thread owns the camera permission, the preview, the wake lock, storage, the screen and the page notes
// that go into the recording's journal.

import "./style.css";
import { cameraSupported, describeError, listCameras, openCamera, preferredCamera, stopStream } from "./app/camera";
import { outcomeOf } from "./app/outcome";
import { loadPrefs, type Prefs, savePrefs } from "./app/prefs";
import { saveRecording } from "./app/save";
import { getRecording, listSessions, putSession } from "./app/store";
import type { CoreUpdate, SessionResult } from "./core/codes";
import type { Recording, SessionConfig } from "./session/recording";
import { DebugPanel } from "./ui/debug-panel";
import { byId, h, paintGrid } from "./ui/dom";
import {
  DOCTOR_TEXT,
  FAILURE_SHORT,
  HINT_TEXT,
  QUALITY_TEXT,
  RESET_TEXT,
  RESTARTED_TEXT,
  resultView,
  SEARCHING_TEXT,
  STATE_TEXT,
} from "./ui/texts";
import { WaveView } from "./ui/wave";
import type { FromWorker, ToWorker } from "./worker/protocol";

type Screen = "setup" | "home" | "measure" | "result";

const pageErrors: string[] = [];
window.addEventListener("error", (e) => {
  pageErrors.push(String(e.message));
  pageNote(`page error: ${e.message}`);
});
window.addEventListener("unhandledrejection", (e) => {
  pageErrors.push(String(e.reason));
  pageNote(`unhandled rejection: ${String(e.reason)}`);
});

const ui = {
  fatal: byId("fatal"),
  setup: byId("setup"),
  allow: byId<HTMLButtonElement>("allow"),
  camera: byId<HTMLSelectElement>("camera"),
  setupVideo: byId<HTMLVideoElement>("setup-video"),
  setupDone: byId<HTMLButtonElement>("setup-done"),
  setupError: byId("setup-error"),
  home: byId("home"),
  homeError: byId("home-error"),
  start: byId<HTMLButtonElement>("start"),
  cameraLine: byId("camera-line"),
  settings: byId<HTMLButtonElement>("settings"),
  measure: byId("measure"),
  stop: byId<HTMLButtonElement>("stop"),
  state: byId("state"),
  elapsed: byId("elapsed"),
  liveVideo: byId<HTMLVideoElement>("live-video"),
  arc: byId("ring-arc") as unknown as SVGCircleElement,
  heart: byId("heart"),
  bpm: byId("bpm"),
  progress: byId("progress"),
  clean: byId("clean"),
  hint: byId("hint"),
  result: byId("result"),
  resultTitle: byId("result-title"),
  rBpm: byId("r-bpm"),
  rUnit: byId("r-unit"),
  rQuality: byId("r-quality"),
  rNotes: byId("r-notes"),
  rDoctor: byId("r-doctor"),
  again: byId<HTMLButtonElement>("again"),
  refStart: byId<HTMLInputElement>("ref-start"),
  refEnd: byId<HTMLInputElement>("ref-end"),
  refCond: byId<HTMLSelectElement>("ref-cond"),
  save: byId<HTMLButtonElement>("save"),
  saveStatus: byId("save-status"),
  history: byId("history"),
  sessionList: byId<HTMLUListElement>("session-list"),
  tools: byId("tools"),
  debugToggle: byId<HTMLButtonElement>("debug-toggle"),
  debug: byId("debug"),
  replayFile: byId<HTMLInputElement>("replay-file"),
  replaySpeed: byId<HTMLSelectElement>("replay-speed"),
  liveGrid: byId("live-grid"),
  version: byId("dbg-version"),
  announce: byId("announce"),
};

const wave = new WaveView(byId<HTMLCanvasElement>("wave"));
const debug = new DebugPanel();
const worker = new Worker(new URL("./worker/worker.ts", import.meta.url), { type: "module" });
const send = (m: ToWorker, transfer: Transferable[] = []) => worker.postMessage(m, transfer);

let screenNow: Screen = "home";
let prefs: Prefs | null = loadPrefs();
let coreReady = false;
let setupStream: MediaStream | null = null;
let previewTrack: MediaStreamTrack | null = null;
let wakeLock: WakeLockSentinel | null = null;
let lastState: string | null = null;
let current: { id: string; recording: Recording } | null = null;
let replaying = false;
/** The camera is opening or running in the worker. */
let cameraOn = false;
/** The worker has the camera: page notes go to it (before that they wait in `pendingNotes`). */
let cameraSent = false;
/** «Отмена» or the page hidden while the camera was being opened, or «Отмена» during the measurement. */
let cancelled = false;
/** The last measurement was reset (finger gone > 2 s, D22): shown until the new attempt has clean time. */
let resetNotice = false;
/** The worker announced a reset: the next `done` is that attempt, the next `started` the new one (D29). */
let restarting = false;
let cameraLabels: string[] = [];
const pendingNotes: { t: string; text: string }[] = [];
/** Elapsed seconds of the attempt when the core entered MEASURING (null outside it). */
let measuringSince: number | null = null;
/** The reset text stays this long into the new attempt's measuring at most (then the real state). */
const RESTARTED_SHOW_S = 5;
/** The chosen camera was not available: said in the hint line whenever the core has no hint. */
let cameraWarning = "";

const screenId = `${screen.width}x${screen.height}@${window.devicePixelRatio}`;

/** A page event for the journal of the recording (design §6.1): taps, visibility, wake lock, camera opening. */
function pageNote(text: string): void {
  if (cameraOn && cameraSent) send({ type: "note", kind: "page", text });
  else pendingNotes.push({ t: new Date().toISOString(), text });
}

function announce(text: string): void {
  ui.announce.textContent = text;
}

function show(s: Screen): void {
  screenNow = s;
  ui.setup.hidden = s !== "setup";
  ui.home.hidden = s !== "home";
  ui.measure.hidden = s !== "measure";
  ui.result.hidden = s !== "result";
  const aside = s === "home" || s === "result";
  ui.history.hidden = !aside;
  ui.tools.hidden = !aside;
  ui.debug.hidden = !aside || !debug.open;
  if (s === "measure") window.scrollTo(0, 0);
  updateButtons();
}

function updateButtons(): void {
  const busy = cameraOn || replaying;
  ui.start.disabled = !coreReady || !prefs || busy;
  ui.again.disabled = !coreReady || !prefs || busy;
  ui.settings.disabled = busy;
  ui.replayFile.disabled = busy;
  for (const b of ui.sessionList.querySelectorAll("button")) b.disabled = busy;
}

function showCameraLine(): void {
  ui.cameraLine.textContent = prefs ? `Камера: ${prefs.cameraLabel ?? "задняя"}.` : "";
}

function resetStage(): void {
  ui.state.textContent = STATE_TEXT.PREPARING;
  showBpm(0);
  ui.hint.textContent = "";
  ui.elapsed.textContent = "";
  ui.heart.classList.remove("on");
  showProgress(0, 18);
  wave.clear();
  lastState = null;
  resetNotice = false;
  measuringSince = null;
}

function showProgress(clean: number, target: number): void {
  const share = Math.max(0, Math.min(1, clean / target));
  ui.arc.style.strokeDashoffset = String(100 - share * 100);
  ui.arc.style.opacity = share > 0 ? "1" : "0";
  ui.progress.setAttribute("aria-valuenow", clean.toFixed(1));
  ui.progress.setAttribute("aria-valuemax", String(target));
  ui.clean.textContent = `${clean.toFixed(0)} из ${target} с чистого сигнала`;
}

function showBpm(bpm: number): void {
  ui.bpm.textContent = bpm > 0 ? String(bpm) : "—";
  ui.bpm.classList.toggle("empty", bpm <= 0);
}

/** The line under the dial: the reset while it is news, then whether the core has found the pulse. */
function stateLine(u: CoreUpdate, elapsed: number): string {
  if (u.state !== "MEASURING") {
    measuringSince = null;
    if (!resetNotice) return STATE_TEXT[u.state];
    return u.state === "SETTLING" ? RESTARTED_TEXT : RESET_TEXT;
  }
  measuringSince ??= elapsed;
  if (resetNotice && u.cleanS <= 0 && elapsed - measuringSince < RESTARTED_SHOW_S) return RESTARTED_TEXT;
  resetNotice = false;
  return u.liveBpm > 0 ? STATE_TEXT.MEASURING : SEARCHING_TEXT;
}

function showUpdate(u: CoreUpdate, elapsed: number, beats: number): void {
  if (lastState === "MEASURING" && u.state === "WAITING_FINGER") resetNotice = true;
  lastState = u.state;
  const text = stateLine(u, elapsed);
  if (text !== ui.state.textContent) {
    ui.state.textContent = text;
    announce(text);
  }
  showBpm(u.liveBpm);
  ui.heart.classList.toggle("on", u.liveBpm > 0);
  ui.hint.textContent = HINT_TEXT[u.hint] || cameraWarning;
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
  ui.resultTitle.textContent = ok ? "Итог" : "Замер не удался";
  ui.rBpm.textContent = v.headline;
  ui.rUnit.hidden = !ok;
  ui.rQuality.textContent = v.quality;
  ui.rQuality.className = `r-quality ${r?.quality ?? ""}`;
  ui.rNotes.replaceChildren(...v.notes.map((n) => h("p", {}, n)));
  ui.rDoctor.textContent = DOCTOR_TEXT;
  ui.refStart.value = "";
  ui.refEnd.value = "";
  ui.saveStatus.textContent = "";
  show("result");
  announce(ok ? `Пульс ${v.headline} ударов в минуту. ${v.quality}. ${v.notes.join(" ")}` : v.notes.join(" "));
}

/** Back home after a camera that ended without a result; `why` (if any) is shown above «Измерить». */
function goHome(why = ""): void {
  ui.homeError.textContent = why;
  ui.homeError.hidden = why === "";
  show("home");
}

async function releaseCapture(): Promise<void> {
  previewTrack?.stop();
  previewTrack = null;
  ui.liveVideo.srcObject = null;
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
  ui.setupDone.disabled = ui.camera.options.length === 0;
  show("setup");
}

function closeSetup(): void {
  const opt = ui.camera.selectedOptions[0];
  prefs = { cameraId: opt?.value ?? null, cameraLabel: opt?.text ?? null };
  savePrefs(prefs);
  stopSetupPreview();
  showCameraLine();
  goHome();
}

// ----- measurement -----

async function requestWakeLock(): Promise<string> {
  if (!("wakeLock" in navigator)) return "absent";
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => pageNote("wake lock released"));
    return "ok";
  } catch (e) {
    return `error: ${(e as Error).name}`;
  }
}

/** On a tap (D30): the gesture lets Safari give the camera, the torch and the wake lock. */
async function startCamera(): Promise<void> {
  if (cameraOn || replaying || !prefs) return;
  cameraOn = true;
  cameraSent = false;
  cancelled = false;
  restarting = false;
  cameraWarning = "";
  pendingNotes.length = 0;
  pageNote("tap: measure");
  resetStage();
  debug.reset();
  ui.liveVideo.hidden = false;
  show("measure");
  // Both asked at once, inside the tap: the camera must not wait for the wake lock.
  const wakeAsked = requestWakeLock();
  const t0 = performance.now();
  let stream: MediaStream;
  let wake = "pending";
  try {
    stream = await openCamera(prefs.cameraId);
    wake = await wakeAsked;
    pageNote(`wake lock: ${wake}`);
    if (cancelled) {
      stopStream(stream);
      throw new DOMException("stopped while opening the camera", "AbortError");
    }
  } catch (e) {
    cameraOn = false;
    await wakeAsked; // never rejects; released below with the capture
    await releaseCapture();
    goHome((e as Error).name === "AbortError" ? "" : describeError(e));
    return;
  }
  const track = stream.getVideoTracks()[0];
  pageNote(`camera opened in ${Math.round(performance.now() - t0)} ms: ${track.label}`);
  if (prefs.cameraLabel && track.label && track.label !== prefs.cameraLabel) {
    pageNote(`chosen camera "${prefs.cameraLabel}" not available`);
    cameraWarning = `Выбранная камера недоступна — снимает «${track.label}». Проверьте настройку.`;
    ui.hint.textContent = cameraWarning;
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
  ui.liveVideo.play().catch((e) => pageNote(`preview play: ${(e as Error).name}`));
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
    wake_lock: wake,
    app: import.meta.env.MODE,
    page_log: [...pendingNotes],
  };
  pendingNotes.length = 0;
  debug.showCamera({ camera: track.label, settings: track.getSettings() });
  if (cancelled) {
    track.stop();
    cameraOn = false;
    await releaseCapture();
    goHome();
    return;
  }
  try {
    send({ type: "camera", track, config, meta }, [track]);
    cameraSent = true;
  } catch (e) {
    track.stop();
    cameraOn = false;
    await releaseCapture();
    goHome(`Браузер не передал камеру в воркер: ${(e as Error).message}`);
  }
}

async function startReplay(name: string, text: string): Promise<void> {
  if (cameraOn || replaying) return;
  stopSetupPreview();
  replaying = true;
  cancelled = false;
  ui.liveVideo.hidden = true;
  resetStage();
  debug.reset();
  show("measure");
  send({ type: "replay", name, text, speed: Number(ui.replaySpeed.value) });
}

/** Keeps a recording on the phone; a failure is said on the result screen (`shown`) or above «Измерить». */
function store(recording: Recording, id: string, shown: boolean): void {
  putSession(id, recording)
    .then(renderSessions)
    .catch((e) => {
      const text = `Запись не сохранилась на телефоне (${(e as Error).name}) — сохраните её файлом.`;
      pageNote(text);
      if (shown) ui.saveStatus.textContent = text;
      else if (screenNow === "home") goHome(text);
    });
}

function onDone(result: SessionResult | null, recording: Recording): void {
  if (recording.source === "app") recording.errors_page = pageErrors.splice(0);
  const o = outcomeOf(recording, { restart: restarting, cancelled });
  const wasRestart = restarting;
  restarting = false;
  if (!wasRestart) replaying = false;
  const id = `${recording.created}-${Math.random().toString(36).slice(2, 7)}`;
  if (o.show) {
    current = { id: o.store ? id : "", recording };
    showResult(result);
    if (result) debug.showResult(result);
  } else if (!wasRestart) {
    goHome();
  }
  if (o.store) store(recording, id, o.show);
}

/** The watch readings go into the stored recording as they are typed. */
function storeReference(): void {
  if (!current?.id) return;
  const num = (el: HTMLInputElement) => (Number.isFinite(el.valueAsNumber) ? el.valueAsNumber : null);
  current.recording.reference = {
    device: "Apple Watch",
    start_bpm: num(ui.refStart),
    end_bpm: num(ui.refEnd),
    condition: ui.refCond.value,
  };
  putSession(current.id, current.recording).catch(() => {});
}

async function onSave(): Promise<void> {
  if (!current) return;
  storeReference();
  const how = await saveRecording(current.recording);
  ui.saveStatus.textContent = how === "cancelled" ? "" : "Файл записи передан.";
}

// ----- stored sessions -----

function outcome(m: Awaited<ReturnType<typeof listSessions>>[number]): [string, string] {
  if (m.restart) return ["", "сброшен: палец убран"];
  const r = m.result;
  if (!r) return ["", "без итога"];
  if (r.status === "completed") return [String(r.pulse_bpm), r.quality ? QUALITY_TEXT[r.quality] : ""];
  return ["", `не удался: ${FAILURE_SHORT[r.failure_reason ?? "low_quality"]}`];
}

async function renderSessions(): Promise<void> {
  let list: Awaited<ReturnType<typeof listSessions>>;
  try {
    list = await listSessions();
  } catch {
    ui.sessionList.replaceChildren(h("li", {}, "Хранилище недоступно в этом режиме браузера."));
    return;
  }
  if (list.length === 0) {
    ui.sessionList.replaceChildren(h("li", {}, h("span", { class: "fine" }, "Пока нет замеров.")));
    return;
  }
  ui.sessionList.replaceChildren(
    ...list.map((m) => {
      const when = new Date(m.created).toLocaleString("ru-RU", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
      const [bpm, note] = outcome(m);
      const save = h("button", { type: "button" }, "Файл");
      const play = h("button", { type: "button", "aria-label": "Проиграть запись" }, "▶");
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
      const what = h("span", { class: "what" }, ...(bpm ? [h("b", {}, bpm)] : []), h("span", {}, note));
      return h("li", {}, h("span", { class: "when" }, when), what, play, save);
    }),
  );
  updateButtons();
}

// ----- worker -----

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "ready":
      coreReady = true;
      ui.version.textContent = m.version;
      updateButtons();
      break;
    case "fatal":
      ui.fatal.hidden = false;
      ui.fatal.textContent = `Ядро не загрузилось: ${m.message}`;
      break;
    case "started":
      if (m.source === "camera") {
        const reset = resetNotice;
        resetStage();
        resetNotice = reset;
        ui.state.textContent = reset ? RESET_TEXT : STATE_TEXT.PREPARING;
        debug.reset();
      }
      announce(m.source === "camera" ? "Замер начался" : `Проигрывание ${m.name}`);
      break;
    case "restart":
      restarting = true;
      resetNotice = true;
      ui.state.textContent = RESET_TEXT;
      break;
    case "camera-end":
      cameraOn = false;
      cameraSent = false;
      void releaseCapture().then(() => {
        updateButtons();
        if (screenNow === "measure" && !replaying) {
          const quiet = m.reason === "stopped by user" || m.reason === "page hidden";
          goHome(quiet ? "" : `Камера выключилась (${m.reason}). Попробуйте ещё раз.`);
        }
      });
      break;
    case "tick":
      wave.push(m.waves);
      showUpdate(m.update, m.elapsed, m.beats);
      break;
    case "grid":
      paintGrid(ui.liveGrid, m.grid);
      break;
    case "debug":
      if (debug.open) debug.showSnapshot(m.snapshot, m.stats);
      break;
    case "log":
      debug.addLog(m.entry);
      break;
    case "done":
      onDone(m.result, m.recording);
      break;
    case "error":
      pageNote(`worker error: ${m.message}`);
      if (cameraOn || replaying) {
        cameraOn = false;
        replaying = false;
        void releaseCapture().then(() => goHome(m.message));
      }
      break;
  }
};
worker.onerror = (e) => {
  ui.fatal.hidden = false;
  ui.fatal.textContent = `Ошибка воркера: ${e.message}`;
  if (cameraOn || replaying) {
    cameraOn = false;
    replaying = false;
    void releaseCapture().then(() => goHome());
  }
};

// ----- wiring -----

document.addEventListener("visibilitychange", () => {
  pageNote(`visibility: ${document.visibilityState}`);
  if (document.hidden && cameraOn) {
    cancelled = true;
    send({ type: "stop", reason: "hidden" });
    previewTrack?.stop();
  }
});

ui.allow.onclick = () => void onAllow();
ui.camera.onchange = () => void startSetupPreview();
ui.setupDone.onclick = closeSetup;
ui.settings.onclick = openSetup;
ui.start.onclick = () => void startCamera();
ui.again.onclick = () => void startCamera();
ui.stop.onclick = () => {
  pageNote("tap: cancel");
  cancelled = true;
  send({ type: "stop", reason: "user" });
  if (!cameraSent && !replaying) goHome();
};
ui.save.onclick = () => void onSave();
for (const el of [ui.refStart, ui.refEnd]) el.oninput = storeReference;
ui.refCond.onchange = storeReference;
ui.debugToggle.onclick = () => {
  const open = debug.toggle();
  ui.debugToggle.setAttribute("aria-expanded", String(open));
};
ui.replayFile.onchange = async () => {
  const file = ui.replayFile.files?.[0];
  if (!file) return;
  ui.replayFile.value = "";
  await startReplay(file.name, await file.text());
};

showCameraLine();
resetStage();
void renderSessions();
if (!cameraSupported()) {
  goHome("Камера в этом браузере недоступна — можно только проиграть файл записи.");
} else if (!prefs) {
  openSetup();
} else {
  goHome();
}
