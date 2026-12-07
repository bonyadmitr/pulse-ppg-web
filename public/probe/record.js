"use strict";

const $ = (id) => document.getElementById(id);
const G = 9.80665;
const HP_RC = 1 / (2 * Math.PI * 0.5);
const errors = [];
let recording = null;
let worker = null;
let devices = [];
let previewStream = null;
const screenId = `${screen.width}x${screen.height}@${devicePixelRatio}`;

window.addEventListener("error", (e) => errors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));

const status = (text) => ($("status").textContent = text);

const hp = { last: null, prev: [0, 0, 0], out: [0, 0, 0], value: NaN, permission: null };

function onMotion(e) {
  const a = e.acceleration;
  if (!a || a.x === null) return;
  const v = [a.x, a.y, a.z];
  const now = e.timeStamp / 1000;
  if (hp.last !== null) {
    const dt = Math.max(1e-3, now - hp.last);
    const alpha = HP_RC / (HP_RC + dt);
    for (let i = 0; i < 3; i++) hp.out[i] = alpha * (hp.out[i] + v[i] - hp.prev[i]);
    hp.value = Math.hypot(...hp.out) / G;
    worker?.postMessage({ type: "accel", g: hp.value });
  }
  hp.last = now;
  hp.prev = v;
}

async function allow() {
  if (typeof DeviceMotionEvent?.requestPermission === "function") {
    DeviceMotionEvent.requestPermission()
      .then((r) => (hp.permission = r))
      .catch((e) => (hp.permission = `error: ${e}`));
  } else {
    hp.permission = "not required";
  }
  window.addEventListener("devicemotion", onMotion);
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    s.getTracks().forEach((t) => t.stop());
    devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    const sel = $("cam");
    sel.innerHTML = "";
    for (const d of devices) sel.add(new Option(d.label || d.deviceId.slice(0, 8), d.deviceId));
    const uw = devices.find((d) => /ultra/i.test(d.label));
    if (uw) sel.value = uw.deviceId;
    sel.disabled = $("run").disabled = false;
    sel.onchange = startPreview;
    await startPreview();
  } catch (e) {
    errors.push(`getUserMedia: ${e.name} ${e.message}`);
    status(`Камера недоступна: ${e.name}`);
  }
}

function stopPreview() {
  previewStream?.getTracks().forEach((t) => t.stop());
  previewStream = null;
  $("preview").srcObject = null;
}

async function startPreview() {
  stopPreview();
  try {
    previewStream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: $("cam").value }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 60 } },
    });
    const video = $("preview");
    video.srcObject = previewStream;
    await video.play();
    status("Поднесите палец к объективам: тот, на котором картинка темнеет, — нужный. Затем «Запись».");
  } catch (e) {
    errors.push(`preview: ${e.name} ${e.message}`);
    status(`Предпросмотр не включился: ${e.name}`);
  }
}

function drawGrid(cells) {
  const grid = $("grid");
  if (grid.children.length !== 16) for (let i = 0; i < 16; i++) grid.appendChild(document.createElement("div"));
  cells.forEach(([r, g, b], i) => {
    grid.children[i].style.background = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
  });
}

function showLive(s) {
  drawGrid(s.cells);
  const bad = (ok) => (ok ? "" : "  ←");
  $("live").textContent =
    `${s.elapsed.toFixed(1)} / 50 с   ${s.fps.toFixed(0)} к/с\n` +
    `R ${s.r.toFixed(2)}  G ${s.g.toFixed(2)}  B ${s.b.toFixed(2)}${bad(s.r >= 0.3)}\n` +
    `R/G ${s.rg.toFixed(2)}${bad(s.rg > 1.6)}   R/B ${s.rb.toFixed(2)}${bad(s.rb > 1.6)}\n` +
    `засветка R ${(s.clip * 100).toFixed(1)} %${bad(s.clip <= 0.02)}\n` +
    `ровность ${s.cov.toFixed(2)}${bad(s.cov < 0.35)}   движение ${Number.isFinite(hp.value) ? hp.value.toFixed(3) : "—"} g`;
}

async function run() {
  $("run").disabled = $("save").disabled = true;
  recording = null;
  let wake = "absent";
  if ("wakeLock" in navigator) {
    try {
      await navigator.wakeLock.request("screen");
      wake = "ok";
    } catch (e) {
      wake = `error: ${e.name}`;
    }
  }
  const camera = $("cam").selectedOptions[0]?.text ?? "";
  try {
    if (!previewStream?.getVideoTracks()[0] || previewStream.getVideoTracks()[0].readyState !== "live") await startPreview();
    const track = previewStream.getVideoTracks()[0];
    const preview = track.clone();
    previewStream = null;
    const video = $("preview");
    video.srcObject = new MediaStream([preview]);
    video.play().catch((e) => errors.push(`preview during recording: ${e}`));
    worker = new Worker("record-worker.js");
    const done = new Promise((resolve) => {
      worker.onmessage = ({ data }) => {
        if (data.type === "status") status(data.text);
        else if (data.type === "live") showLive(data);
        else resolve(data);
      };
    });
    worker.onerror = (e) => errors.push(`worker: ${e.message}`);
    const onHide = () => document.hidden && worker?.postMessage({ type: "hidden" });
    document.addEventListener("visibilitychange", onHide);
    worker.postMessage({ type: "start", track, seconds: 50 }, [track]);
    const { type: _type, frames = [], events = [], ...meta } = await done;
    const out = meta;
    document.removeEventListener("visibilitychange", onHide);
    worker.terminate();
    worker = null;
    preview.stop();
    video.srcObject = null;
    recording = {
      format: "pulse-ppg-recording",
      version: 1,
      source: "probe-record",
      platform_emulated: true,
      created: new Date().toISOString(),
      user_agent: navigator.userAgent,
      config: { model_id: `web ${screenId}`, mode: "web_floating", wb_locked: out.wb_manual === "ok" },
      screen: screenId,
      camera_label: camera,
      cameras: devices.map((d) => d.label),
      wake_lock: wake,
      motion_permission: hp.permission,
      errors,
      ...meta,
      input: { frames, events },
    };
    status(out.error ? `Ошибка: ${out.error}` : `Готово: ${frames.length} кадров. Нажмите «Сохранить запись».`);
    $("save").disabled = false;
    startPreview();
  } catch (e) {
    errors.push(`${e.name}: ${e.message}`);
    status(`Ошибка: ${e.name}`);
  }
  $("run").disabled = false;
}

async function save() {
  const num = (id) => (Number.isFinite($(id).valueAsNumber) ? $(id).valueAsNumber : null);
  recording.reference = { device: "Apple Watch", start_bpm: num("watch0"), end_bpm: num("watch1"), condition: $("cond").value };
  const name = `rec-${screen.width}x${screen.height}-${recording.created.replace(/[:.]/g, "-")}.json`;
  const blob = new Blob([JSON.stringify(recording)], { type: "application/json" });
  const file = new File([blob], name, { type: "application/json" });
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
  a.download = name;
  a.click();
}

$("perm").onclick = allow;
$("run").onclick = run;
$("save").onclick = save;
