// The page (design §4.5, D30): one screen at a time — setup once (the camera), home with «Измерить», the measurement
// alone on the screen (the dial: the camera's light, the clean-signal ring, the pulse; the wave; the hint), then the
// result with the previous measurements. The camera opens on the tap and closes with the result. The worker owns the
// core; this thread owns the camera permission, the preview, the wake lock, storage, the screen and the page notes
// that go into the recording's journal.

import "./style.css";
import { cameraSupported, describeError, listCameras, openCamera, preferredCamera, stopStream } from "./app/camera";
import { Journal } from "./app/journal";
import { outcomeOf } from "./app/outcome";
import { loadPrefs, type Prefs, savePrefs } from "./app/prefs";
import { gzipped, type ReportHead, reportParts, sizeText } from "./app/report";
import { saveBlob } from "./app/save";
import { clearSessions, getRecording, listSessions, putSession } from "./app/store";
import type { CoreUpdate, SessionResult } from "./core/codes";
import type { Recording, SessionConfig } from "./session/recording";
import { byId, h } from "./ui/dom";
import { RING_START, stepRing } from "./ui/ring";
import { DOCTOR_TEXT, FAILURE_SHORT, HINT_TEXT, QUALITY_TEXT, resultView, STATE_TEXT } from "./ui/texts";
import { WaveView } from "./ui/wave";
import type { FromWorker, ToWorker } from "./worker/protocol";

type Screen = "setup" | "home" | "measure" | "result";

const pageErrors: string[] = [];
/** The journal across measurements (D31): everything here, also what happens between measurements. */
const journal = new Journal();
window.addEventListener("error", (e) => {
  pageErrors.push(String(e.message));
  pageNote(`page error: ${e.message}`, "error");
});
window.addEventListener("unhandledrejection", (e) => {
  pageErrors.push(String(e.reason));
  pageNote(`unhandled rejection: ${String(e.reason)}`, "error");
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
  dialLabel: byId("dial-label"),
  howto: byId("howto"),
  liveVideo: byId<HTMLVideoElement>("live-video"),
  lensView: byId("lens-view"),
  arc: byId("ring-arc") as unknown as SVGCircleElement,
  heart: byId("heart"),
  bpm: byId("bpm"),
  progress: byId("progress"),
  hint: byId("hint"),
  result: byId("result"),
  resultTitle: byId("result-title"),
  rBpm: byId("r-bpm"),
  rUnit: byId("r-unit"),
  rQuality: byId("r-quality"),
  rNotes: byId("r-notes"),
  rDoctor: byId("r-doctor"),
  again: byId<HTMLButtonElement>("again"),
  history: byId("history"),
  exportButton: byId<HTMLButtonElement>("export"),
  exportStatus: byId("export-status"),
  clearButton: byId<HTMLButtonElement>("clear"),
  siteVersion: byId("site-version"),
  wave: byId<HTMLCanvasElement>("wave"),
  sessionList: byId<HTMLUListElement>("session-list"),
  announce: byId("announce"),
};

const wave = new WaveView(byId<HTMLCanvasElement>("wave"));
const worker = new Worker(new URL("./worker/worker.ts", import.meta.url), { type: "module" });
const send = (m: ToWorker, transfer: Transferable[] = []) => worker.postMessage(m, transfer);

let screenNow: Screen = "home";
let prefs: Prefs | null = loadPrefs();
let coreReady = false;
let setupStream: MediaStream | null = null;
let previewTrack: MediaStreamTrack | null = null;
let wakeLock: WakeLockSentinel | null = null;
let lastState: string | null = null;
/** The measurement ring (D33) and when the finger was found (ms, `performance.now`), null while there is no finger. */
let ring = RING_START;
let fingerAt: number | null = null;
/** Core version (for the journal and the report file). */
let coreVersion = "";
declare const __SITE_VERSION__: string;
/** The camera is opening or running in the worker. */
let cameraOn = false;
/** The worker has the camera: page notes go to it (before that they wait in `pendingNotes`). */
let cameraSent = false;
/** «Отмена» or the page hidden while the camera was being opened, or «Отмена» during the measurement. */
let cancelled = false;
/** The worker announced a reset: the next `done` is that attempt, the next `started` the new one (D29). */
let restarting = false;
let cameraLabels: string[] = [];
const pendingNotes: { t: string; text: string }[] = [];
/** The chosen camera was not available: said in the hint line whenever the core has no hint. */
let cameraWarning = "";
/** The worker announced a reset: its next `started` continues the measurement on screen. */
let continuing = false;
/** The report file is being collected: neither a second collection nor «Очистить» meanwhile. */
let preparing = false;

const screenId = `${screen.width}x${screen.height}@${window.devicePixelRatio}`;

/** A page event (design §6.1): into the general journal, and into the running recording's journal (or the next
 *  camera's `page_log` until the worker has the camera). */
function pageNote(text: string, kind = "page"): void {
  journal.add(kind, text);
  if (cameraOn && cameraSent) send({ type: "note", kind: "page", text });
  else if (cameraOn) pendingNotes.push({ t: new Date().toISOString(), text });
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
  ui.history.hidden = !(s === "home" || s === "result");
  if (s === "measure") window.scrollTo(0, 0);
  updateButtons();
}

function updateButtons(): void {
  const busy = cameraOn;
  ui.start.disabled = !coreReady || !prefs || busy;
  ui.again.disabled = !coreReady || !prefs || busy;
  ui.settings.disabled = busy;
  ui.exportButton.disabled = busy || preparing;
  ui.clearButton.disabled = busy || preparing;
}

function showCameraLine(): void {
  ui.cameraLine.textContent = prefs ? `Камера: ${prefs.cameraLabel ?? "задняя"}.` : "";
}

/** A new attempt after a reset: the ring and the wave start over, the state line and the screen reader stay quiet. */
function quietRestart(): void {
  showBpm(0);
  ui.heart.classList.remove("on");
  resetRing();
  wave.clear();
  lastState = null;
}

function resetStage(): void {
  ui.state.textContent = STATE_TEXT.PREPARING;
  ui.dialLabel.textContent = "Включаю камеру";
  showWaiting(true);
  showBpm(0);
  ui.hint.textContent = "";
  ui.heart.classList.remove("on");
  resetRing();
  wave.clear();
  lastState = null;
}

function resetRing(): void {
  ring = RING_START;
  fingerAt = null;
  showProgress(0);
}

function showProgress(share: number): void {
  ui.arc.style.strokeDashoffset = String(100 - share * 100);
  ui.arc.style.opacity = share > 0 ? "1" : "0";
  ui.progress.setAttribute("aria-valuenow", String(Math.round(share * 100)));
}

/** D33: the ring starts with the measurement (the finger found and the exposure locked) and moves on smoothly
 *  (`stepRing`); before it, it is empty. */
function advanceRing(u: CoreUpdate): void {
  if (u.state === "PREPARING" || u.state === "WAITING_FINGER" || u.state === "SETTLING") {
    if (fingerAt !== null) resetRing();
    return;
  }
  const now = performance.now();
  fingerAt ??= now;
  const real = Number.isFinite(u.cleanS) ? u.cleanS / u.targetS : 0;
  ring = stepRing(ring, (now - fingerAt) / 1000, real);
  showProgress(ring.shown);
}

/** The number only once the core has a live pulse; before that the dial shows its label alone. */
function showBpm(bpm: number): void {
  ui.bpm.textContent = bpm > 0 ? String(bpm) : "";
  ui.bpm.parentElement?.classList.toggle("no-number", bpm <= 0);
}

/** The line under the dial: the core's state. While measuring it stays one calm line (D40): a vanished live number is
 *  told by «Ищу пульс» in the dial, not by a new instruction that reads as blame. A reset (finger gone > 2 s) is not
 *  told — the measurement simply goes on (D31); the journal has it. */
function stateLine(u: CoreUpdate): string {
  return STATE_TEXT[u.state];
}

/** The short label inside the dial (as the apps do): where the finger is, until the pulse shows. */
function dialLabel(u: CoreUpdate): string {
  switch (u.state) {
    case "PREPARING":
      return "Включаю камеру";
    case "WAITING_FINGER":
      return "Нет пальца";
    case "SETTLING":
      return "Палец на месте";
    case "MEASURING":
      return u.liveBpm > 0 ? "" : "Ищу пульс";
    default:
      return "";
  }
}

/** Before the finger: the camera in the dial and the picture of how to place it below the lines; then only the
 *  measurement. Nothing above the picture moves (the dial and the lines keep their size). */
function showWaiting(waiting: boolean): void {
  ui.howto.hidden = !waiting;
}

function showUpdate(u: CoreUpdate, beats: number): void {
  if (u.state !== lastState) journal.add("state", u.state);
  lastState = u.state;
  showWaiting(u.state === "PREPARING" || u.state === "WAITING_FINGER");
  ui.dialLabel.textContent = dialLabel(u);
  const text = stateLine(u);
  if (text !== ui.state.textContent) {
    ui.state.textContent = text;
    announce(text);
  }
  showBpm(u.liveBpm);
  ui.heart.classList.toggle("on", u.liveBpm > 0);
  ui.wave.classList.toggle("searching", u.quality !== "GOOD" && u.quality !== "FAIR");
  // while waiting, the state line already says where the finger goes
  const hint = u.state === "WAITING_FINGER" && u.hint === "PLACE_FINGER" ? "NONE" : u.hint;
  ui.hint.textContent = HINT_TEXT[hint] || cameraWarning;
  advanceRing(u);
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
  ui.rUnit.hidden = !ok;
  ui.rQuality.textContent = v.quality;
  ui.rQuality.className = `r-quality ${r?.quality ?? ""}`;
  ui.rNotes.replaceChildren(...v.notes.map((n) => h("p", {}, n)));
  ui.rDoctor.textContent = DOCTOR_TEXT;
  show("result");
  reveal(ok ? r.pulse_bpm : null, v.headline);
  announce(ok ? `Пульс ${v.headline} ударов в минуту. ${v.quality}. ${v.notes.join(" ")}` : v.notes.join(" "));
}

const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
let countFrame = 0;

/** The result arrives (D31): the screen rises in, the number counts up to the pulse with an easing. */
function reveal(bpm: number | null, headline: string): void {
  cancelAnimationFrame(countFrame);
  ui.result.classList.remove("reveal");
  void ui.result.offsetWidth; // restart the CSS animation
  ui.result.classList.add("reveal");
  if (bpm === null || reducedMotion?.matches) {
    ui.rBpm.textContent = headline;
    return;
  }
  const t0 = performance.now();
  const step = (now: number) => {
    const k = Math.min(1, (now - t0) / COUNT_MS);
    ui.rBpm.textContent = String(Math.round(bpm * (1 - (1 - k) ** 3)));
    if (k < 1) countFrame = requestAnimationFrame(step);
  };
  ui.rBpm.textContent = "0";
  countFrame = requestAnimationFrame(step);
}

const COUNT_MS = 900;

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
  ui.lensView.classList.remove("live");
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

/** The camera permission before asking (D37): «prompt» means Safari showed its question, which is in the opening time. */
async function cameraPermission(): Promise<string> {
  try {
    return (await navigator.permissions.query({ name: "camera" as PermissionName })).state;
  } catch {
    return "unknown";
  }
}

/** On a tap (D30): the gesture lets Safari give the camera, the torch and the wake lock. */
async function startCamera(): Promise<void> {
  if (cameraOn || !prefs) return;
  cameraOn = true;
  cameraSent = false;
  cancelled = false;
  restarting = false;
  continuing = false;
  cameraWarning = "";
  resetReport();
  pendingNotes.length = 0;
  pageNote("tap: measure");
  resetStage();
  show("measure");
  // Both asked at once, inside the tap: the camera must not wait for the wake lock.
  const wakeAsked = requestWakeLock();
  const permission = cameraPermission(); // not awaited before the camera: the tap's gesture must reach getUserMedia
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
  pageNote(
    `camera opened in ${Math.round(performance.now() - t0)} ms (permission before: ${await permission}): ${track.label}`,
  );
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
  ui.lensView.classList.remove("live");
  ui.liveVideo.srcObject = new MediaStream([previewTrack]);
  ui.liveVideo.requestVideoFrameCallback(() => ui.lensView.classList.add("live"));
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

/** Keeps a recording on the phone; a failure goes into the journal and, on home, above «Измерить». */
function store(recording: Recording, id: string): void {
  putSession(id, recording)
    .then(renderSessions)
    .catch((e) => {
      const text = `Запись не сохранилась на телефоне (${(e as Error).name}).`;
      pageNote(text, "error");
      if (screenNow === "home") goHome(text);
    });
}

/** One line of the general journal per finished attempt. */
function summary(result: SessionResult | null, recording: Recording, restart: boolean): string {
  const frames = recording.input.frames.length;
  const what = !result
    ? "no result (core error)"
    : result.status === "completed"
      ? `completed ${result.pulse_bpm} ${result.quality}`
      : `failed ${result.failure_reason}`;
  const clean = result ? `, clean ${Number(result.clean_seconds).toFixed(1)} s` : "";
  return `${recording.source} attempt ${recording.created}: ${what}${clean}, ${frames} frames${restart ? ", reset (finger gone > 2 s)" : ""}`;
}

function onDone(result: SessionResult | null, recording: Recording): void {
  recording.errors_page = pageErrors.splice(0);
  const o = outcomeOf(recording, { restart: restarting, cancelled });
  journal.add("session", summary(result, recording, restarting));
  journal.flush();
  const wasRestart = restarting;
  restarting = false;
  const id = `${recording.created}-${Math.random().toString(36).slice(2, 7)}`;
  if (o.show) {
    showResult(result);
  } else if (!wasRestart) {
    goHome();
  }
  if (o.store) store(recording, id);
}

/** The report file, prepared by the first tap and sent by the second (D31): Safari shares a file only within a fresh
 *  tap, and collecting ten recordings takes too long for one. Built one recording at a time. */
let report: { name: string; blob: Blob } | null = null;

function resetReport(): void {
  report = null;
  ui.exportButton.textContent = "Отправить журнал и замеры";
  ui.exportStatus.textContent = "";
}

/** «Очистить журнал и замеры»: after a confirmation, the general journal and every stored measurement go, so the next
 *  report holds only what follows. */
async function clearData(): Promise<void> {
  if (!window.confirm("Удалить журнал приложения и все замеры, сохранённые на этом телефоне?")) return;
  resetReport();
  journal.clear();
  let status = "Журнал и замеры удалены.";
  try {
    await clearSessions();
    pageNote("journal and measurements cleared");
  } catch (e) {
    pageNote(`journal cleared; measurements not: ${(e as Error).message}`, "error");
    status = "Журнал удалён, замеры удалить не удалось.";
  }
  await renderSessions();
  ui.exportStatus.textContent = status;
}

async function prepareReport(): Promise<void> {
  preparing = true;
  updateButtons();
  ui.exportStatus.textContent = "Собираю файл…";
  try {
    const metas = await listSessions().catch((e) => {
      pageNote(`report: list failed: ${(e as Error).message}`, "error");
      return [];
    });
    const created = new Date().toISOString();
    const head: ReportHead = { format: "pulse-ppg-bundle", version: 1, created, core: coreVersion, screen: screenId };
    pageNote(`report: journal ${journal.all().length} lines, ${metas.length} recordings`);
    const recordings: string[] = [];
    for (const m of metas) {
      const rec = await getRecording(m.id).catch((e) => {
        pageNote(`report: recording ${m.id} unreadable: ${(e as Error).message}`, "error");
        return null;
      });
      if (rec) recordings.push(JSON.stringify(rec));
    }
    const plain = new Blob(reportParts(head, journal.all(), recordings), { type: "application/json" });
    const gz = await gzipped(plain).catch((e) => {
      pageNote(`report: gzip failed: ${(e as Error).message}`, "error");
      return null;
    });
    const blob = gz ?? plain;
    pageNote(`report: ${plain.size} bytes${gz ? `, gzip ${gz.size}` : ", no gzip"}`);
    report = { name: `ppg-journal-${created.replace(/[:.]/g, "-")}.json${gz ? ".gz" : ""}`, blob };
    ui.exportButton.textContent = `Отправить файл (${sizeText(blob.size)})`;
    ui.exportStatus.textContent = "Файл готов.";
  } catch (e) {
    resetReport();
    ui.exportStatus.textContent = `Не получилось собрать файл: ${(e as Error).message}`;
    pageNote(`report failed: ${(e as Error).message}`, "error");
  } finally {
    preparing = false;
    updateButtons();
  }
}

async function sendReport(): Promise<void> {
  if (!report) return;
  const { name, blob } = report;
  resetReport();
  const how = await saveBlob(name, blob);
  pageNote(`report ${how}: ${blob.size} bytes`);
  journal.flush();
  ui.exportStatus.textContent =
    how === "shared" ? "Файл передан." : how === "downloaded" ? "Файл сохранён в «Загрузки»." : "";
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
      const what = h("span", { class: "what" }, ...(bpm ? [h("b", {}, bpm)] : []), h("span", {}, note));
      return h("li", {}, h("span", { class: "when" }, when), what);
    }),
  );
  updateButtons();
}

/** For the core's load lines (D43): how long the page is open, whether it is on screen and online. */
function loadContext(): string {
  const online = navigator.onLine ? "online" : "offline";
  return `page open ${Math.round(performance.now())} ms, ${document.visibilityState}, ${online}`;
}

/** The bottom line (D39): the site's version, so a reload shows whether Pages updated. */
function showVersion(): void {
  ui.siteVersion.textContent = `Версия ${__SITE_VERSION__}`;
}

// ----- worker -----

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "ready":
      coreReady = true;
      coreVersion = m.version;
      journal.add("page", `core ready: ${m.version}; try ${m.attempt}, ${m.ms} ms; ${loadContext()}`);
      ui.fatal.hidden = true;
      updateButtons();
      break;
    case "core-retry":
      ui.fatal.hidden = false;
      ui.fatal.textContent = "Загружаю сайт ещё раз… Если долго — проверьте интернет или обновите страницу.";
      journal.add("error", `${m.message}; try ${m.attempt}, ${m.ms} ms; ${loadContext()}`);
      break;
    case "started":
      if (continuing) {
        // a new attempt after a reset carries on the same screen: the dial and the wave restart quietly
        continuing = false;
        quietRestart();
      } else {
        resetStage();
        announce("Замер начался");
      }
      break;
    case "restart":
      restarting = true;
      continuing = true;
      break;
    case "camera-end":
      cameraOn = false;
      cameraSent = false;
      journal.add("camera", `camera off: ${m.reason}`);
      void releaseCapture().then(() => {
        updateButtons();
        if (screenNow === "measure") {
          const quiet = m.reason === "stopped by user" || m.reason === "page hidden";
          goHome(quiet ? "" : `Камера выключилась (${m.reason}). Попробуйте ещё раз.`);
        }
      });
      break;
    case "tick":
      wave.push(m.waves);
      showUpdate(m.update, m.beats);
      break;
    case "log": {
      // page notes are journaled where they are made; hints, states and stats stay in the recordings
      const k = m.entry.kind;
      if (k !== "page" && k !== "hint" && k !== "state" && !m.entry.text.startsWith("stats:")) {
        journal.add(m.entry.kind, m.entry.text);
      }
      break;
    }
    case "done":
      onDone(m.result, m.recording);
      break;
    case "error":
      pageNote(`worker error: ${m.message}`, "error");
      if (cameraOn) {
        cameraOn = false;
        void releaseCapture().then(() => goHome(m.message));
      }
      break;
  }
};
worker.onerror = (e) => {
  ui.fatal.hidden = false;
  ui.fatal.textContent = `Ошибка воркера: ${e.message}`;
  journal.add("error", `worker: ${e.message}`);
  if (cameraOn) {
    cameraOn = false;
    void releaseCapture().then(() => goHome());
  }
};

// ----- wiring -----

window.addEventListener("online", () => pageNote("network: online"));
window.addEventListener("offline", () => pageNote("network: offline"));

document.addEventListener("visibilitychange", () => {
  pageNote(`visibility: ${document.visibilityState}`);
  if (document.hidden) journal.flush();
  else if (!coreReady) {
    pageNote("core load asked again: page visible"); // D43: a load cut off in the background is retried at once
    send({ type: "load-core" });
  }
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
  if (!cameraSent) goHome();
};
ui.exportButton.onclick = () => void (report ? sendReport() : prepareReport());
ui.clearButton.onclick = () => void clearData();
window.addEventListener("pagehide", () => journal.flush());
journal.add("page", `page opened; site ${__SITE_VERSION__}; ${screenId}; ${navigator.userAgent}`);
showVersion();

showCameraLine();
resetStage();
void renderSessions();
if (!cameraSupported()) {
  goHome("Камера в этом браузере недоступна.");
} else if (!prefs) {
  openSetup();
} else {
  goHome();
}
