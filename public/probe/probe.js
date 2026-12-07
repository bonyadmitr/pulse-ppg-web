"use strict";

const $ = (id) => document.getElementById(id);
const report = {
  probe_version: 1,
  started: new Date().toISOString(),
  user_agent: navigator.userAgent,
  screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio },
  main_thread: {},
  devices: [],
  runs: [],
  errors: [],
};

window.addEventListener("error", (e) => report.errors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) => report.errors.push(String(e.reason)));

function status(text) {
  $("status").textContent = text;
}

function show() {
  $("out").textContent = JSON.stringify(report, (k, v) => (k === "series" ? `[${v.length} samples]` : v), 1);
  $("share").disabled = $("copy").disabled = false;
}

function featureFlags() {
  return {
    MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor !== "undefined",
    VideoFrame: typeof VideoFrame !== "undefined",
    requestVideoFrameCallback: "requestVideoFrameCallback" in HTMLVideoElement.prototype,
    vibrate: typeof navigator.vibrate === "function",
    wakeLock: "wakeLock" in navigator,
    DeviceMotionEvent: typeof DeviceMotionEvent !== "undefined",
    DeviceMotion_requestPermission: typeof DeviceMotionEvent?.requestPermission === "function",
    canShareFiles: typeof navigator.canShare === "function",
    indexedDB: typeof indexedDB !== "undefined",
  };
}

const motion = { permission: null, events: 0, dt_ms: [], has_acceleration: null, sample: null };
let lastMotion = 0;

function onMotion(e) {
  const now = performance.now();
  if (lastMotion) motion.dt_ms.push(+(now - lastMotion).toFixed(1));
  if (motion.dt_ms.length > 200) motion.dt_ms.shift();
  lastMotion = now;
  motion.events++;
  const a = e.acceleration;
  motion.has_acceleration = !!(a && a.x !== null);
  motion.sample = a ? { x: a.x, y: a.y, z: a.z } : null;
}

async function allow() {
  report.main_thread.features = featureFlags();
  if (report.main_thread.features.DeviceMotion_requestPermission) {
    DeviceMotionEvent.requestPermission()
      .then((r) => (motion.permission = r))
      .catch((e) => (motion.permission = `error: ${e}`));
  } else {
    motion.permission = "not required";
  }
  window.addEventListener("devicemotion", onMotion);
  status("Запрашиваю камеру…");
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    s.getTracks().forEach((t) => t.stop());
    const all = await navigator.mediaDevices.enumerateDevices();
    report.devices = all.filter((d) => d.kind === "videoinput").map((d) => ({ label: d.label, id: d.deviceId, group: d.groupId }));
    const sel = $("cam");
    sel.innerHTML = "";
    for (const d of report.devices) sel.add(new Option(d.label || d.id.slice(0, 8), d.id));
    sel.disabled = $("run").disabled = false;
    status(`Камер: ${report.devices.length}. Выберите заднюю сверхширокую и нажмите «Проба».`);
  } catch (e) {
    report.errors.push(`getUserMedia: ${e.name} ${e.message}`);
    status(`Камера недоступна: ${e.name}`);
  }
  show();
}

async function wakeLock() {
  if (!("wakeLock" in navigator)) return "absent";
  try {
    await navigator.wakeLock.request("screen");
    return "ok";
  } catch (e) {
    return `error: ${e.name}`;
  }
}

function rvfcTest(track, ms) {
  return new Promise((resolve) => {
    if (!("requestVideoFrameCallback" in HTMLVideoElement.prototype)) return resolve({ supported: false });
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.srcObject = new MediaStream([track]);
    const metas = [];
    const t0 = performance.now();
    const step = (_now, m) => {
      metas.push({ captureTime: m.captureTime ?? null, mediaTime: m.mediaTime, presentedFrames: m.presentedFrames, expectedDisplayTime: m.expectedDisplayTime });
      if (performance.now() - t0 < ms) v.requestVideoFrameCallback(step);
      else {
        track.stop();
        resolve({ supported: true, frames: metas.length, first: metas.slice(0, 3), last: metas.slice(-2) });
      }
    };
    v.requestVideoFrameCallback(step);
    v.play().catch((e) => resolve({ supported: true, play_error: String(e) }));
  });
}

async function run() {
  const deviceId = $("cam").value;
  $("run").disabled = true;
  const r = { device_label: $("cam").selectedOptions[0]?.text, t: new Date().toISOString() };
  report.runs.push(r);
  try {
    r.wake_lock = await wakeLock();
    status("Открываю камеру…");
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 60 } },
    });
    const track = stream.getVideoTracks()[0];
    r.capabilities = track.getCapabilities?.() ?? null;
    r.settings_initial = track.getSettings();
    status("Проверяю requestVideoFrameCallback (2 с)…");
    r.rvfc = await rvfcTest(track.clone(), 2000);
    status("Передаю камеру в воркер. Положите палец на объектив и вспышку…");
    const worker = new Worker("worker.js");
    const done = new Promise((resolve) => (worker.onmessage = (e) => (e.data.type === "status" ? status(e.data.text) : resolve(e.data))));
    worker.onerror = (e) => report.errors.push(`worker: ${e.message}`);
    try {
      worker.postMessage({ track, seconds: 12 }, [track]);
      r.track_transfer = "ok";
    } catch (e) {
      r.track_transfer = `error: ${e.name} ${e.message}`;
    }
    if (r.track_transfer === "ok") {
      Object.assign(r, await done);
    } else {
      track.stop();
    }
    worker.terminate();
    r.motion = { ...motion, dt_ms: motion.dt_ms.slice(-20) };
    status("Готово. Нажмите «Сохранить JSON» и пришлите файл.");
  } catch (e) {
    r.error = `${e.name}: ${e.message}`;
    status(`Ошибка: ${e.name}`);
  }
  $("run").disabled = false;
  show();
}

function fileName() {
  return `probe-${report.started.replace(/[:.]/g, "-")}.json`;
}

async function share() {
  const blob = new Blob([JSON.stringify(report)], { type: "application/json" });
  const file = new File([blob], fileName(), { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName();
  a.click();
}

$("perm").onclick = allow;
$("run").onclick = run;
$("share").onclick = share;
$("copy").onclick = () => navigator.clipboard.writeText(JSON.stringify(report)).then(() => status("Скопировано"));
