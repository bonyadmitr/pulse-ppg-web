"use strict";

const MATRICES = {
  bt709: [1.5748, 0.1873, 0.4681, 1.8556],
  bt470bg: [1.402, 0.344136, 0.714136, 1.772],
  smpte170m: [1.402, 0.344136, 0.714136, 1.772],
};
const CLIP = 250 / 255;
const r5 = (v) => Math.round(v * 1e5) / 1e5;

let accel = NaN;
let hidden = false;

function gridFeatures(buf, layout, frame) {
  const fmt = frame.format;
  const w = frame.codedWidth;
  const h = frame.codedHeight;
  const cs = frame.colorSpace || {};
  const [kr, kgb, kgr, kb] = MATRICES[cs.matrix] || MATRICES.bt709;
  const full = cs.fullRange === true;
  const sum = new Float64Array(16 * 3);
  const clip = new Float64Array(16 * 2);
  const cnt = new Float64Array(16);
  for (let y = 0; y < h; y += 4) {
    const row = Math.min(3, Math.floor((y * 4) / h));
    for (let x = 0; x < w; x += 4) {
      let r, g, b;
      if (fmt === "NV12" || fmt === "I420") {
        const Y = buf[layout[0].offset + y * layout[0].stride + x];
        let U, V;
        if (fmt === "NV12") {
          const o = layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1) * 2;
          U = buf[o];
          V = buf[o + 1];
        } else {
          U = buf[layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1)];
          V = buf[layout[2].offset + (y >> 1) * layout[2].stride + (x >> 1)];
        }
        const yf = full ? Y / 255 : (Y - 16) / 219;
        const cb = full ? (U - 128) / 255 : (U - 128) / 224;
        const cr = full ? (V - 128) / 255 : (V - 128) / 224;
        r = yf + kr * cr;
        g = yf - kgb * cb - kgr * cr;
        b = yf + kb * cb;
      } else {
        const o = layout[0].offset + y * layout[0].stride + x * 4;
        const bgr = fmt === "BGRA" || fmt === "BGRX";
        r = buf[o + (bgr ? 2 : 0)] / 255;
        g = buf[o + 1] / 255;
        b = buf[o + (bgr ? 0 : 2)] / 255;
      }
      r = Math.min(1, Math.max(0, r));
      g = Math.min(1, Math.max(0, g));
      b = Math.min(1, Math.max(0, b));
      const c = row * 4 + Math.min(3, Math.floor((x * 4) / w));
      sum[c * 3] += r;
      sum[c * 3 + 1] += g;
      sum[c * 3 + 2] += b;
      if (r >= CLIP) clip[c * 2]++;
      if (g >= CLIP) clip[c * 2 + 1]++;
      cnt[c]++;
    }
  }
  const cell_rgb = [];
  const cell_clip = [];
  for (let c = 0; c < 16; c++) {
    const n = cnt[c] || 1;
    cell_rgb.push([r5(sum[c * 3] / n), r5(sum[c * 3 + 1] / n), r5(sum[c * 3 + 2] / n)]);
    cell_clip.push([r5(clip[c * 2] / n), r5(clip[c * 2 + 1] / n)]);
  }
  return { cell_rgb, cell_clip };
}

function liveStats(f, fps, elapsed) {
  const m = [0, 1, 2].map((k) => f.cell_rgb.reduce((s, c) => s + c[k], 0) / 16);
  const rs = f.cell_rgb.map((c) => c[0]);
  const sd = Math.sqrt(rs.reduce((s, v) => s + (v - m[0]) ** 2, 0) / 16);
  return {
    type: "live", elapsed, fps, cells: f.cell_rgb,
    r: m[0], g: m[1], b: m[2],
    rg: m[0] / Math.max(m[1], 1 / 255), rb: m[0] / Math.max(m[2], 1 / 255),
    clip: f.cell_clip.reduce((s, c) => s + c[0], 0) / 16,
    cov: m[0] > 0 ? sd / m[0] : Infinity,
  };
}

async function apply(track, constraints) {
  try {
    await track.applyConstraints({ advanced: [constraints] });
    return "ok";
  } catch (e) {
    return `error: ${e.name}: ${e.message}`;
  }
}

async function record(track, seconds) {
  const say = (text) => self.postMessage({ type: "status", text });
  const out = { frames: [], events: [], log: [] };
  out.capabilities = track.getCapabilities?.() ?? null;
  out.wb_manual = out.capabilities?.whiteBalanceMode?.includes("manual") ? await apply(track, { whiteBalanceMode: "manual" }) : "absent";
  out.torch = out.capabilities?.torch ? await apply(track, { torch: true }) : "absent";
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let buf = null;
  let t0 = null;
  let lastT = null;
  let lastLive = 0;
  const dts = [];
  say("Запись… держите палец неподвижно");
  while (true) {
    if (hidden) {
      out.log.push("page hidden: stopped");
      break;
    }
    const { value: frame, done } = await reader.read();
    if (done) break;
    const t = frame.timestamp / 1e6;
    if (t0 === null) {
      t0 = t;
      out.video_frame = {
        format: frame.format, codedWidth: frame.codedWidth, codedHeight: frame.codedHeight,
        colorSpace: { matrix: frame.colorSpace?.matrix ?? null, fullRange: frame.colorSpace?.fullRange ?? null },
      };
      out.settings = track.getSettings();
    }
    const size = frame.allocationSize();
    if (!buf || buf.length < size) buf = new Uint8Array(size);
    const layout = await frame.copyTo(buf);
    const f = gridFeatures(buf, layout, frame);
    frame.close();
    let dropped = 0;
    if (lastT !== null) {
      const dt = t - lastT;
      dts.push(dt);
      if (dts.length > 60) dts.shift();
      const med = [...dts].sort((a, b) => a - b)[dts.length >> 1];
      dropped = Math.max(0, Math.round(dt / med) - 1);
    }
    lastT = t;
    out.frames.push({
      t_s: t,
      cell_rgb: f.cell_rgb,
      cell_clip: f.cell_clip,
      dropped_since_prev: dropped,
      accel_hp_g: Number.isFinite(accel) ? r5(accel) : null,
      torch_level: track.getSettings().torch ? 1 : 0,
      lens_id: 0,
    });
    const elapsed = t - t0;
    if (elapsed - lastLive >= 0.2) {
      lastLive = elapsed;
      self.postMessage(liveStats(f, out.frames.length / Math.max(elapsed, 1e-3), elapsed));
    }
    if (elapsed >= seconds) break;
  }
  out.torch_off = await apply(track, { torch: false });
  reader.cancel();
  track.stop();
  return out;
}

self.onmessage = async ({ data }) => {
  if (data.type === "accel") {
    accel = data.g;
    return;
  }
  if (data.type === "hidden") {
    hidden = true;
    return;
  }
  try {
    self.postMessage({ type: "done", ...(await record(data.track, data.seconds)) });
  } catch (e) {
    try { data.track.stop(); } catch {}
    self.postMessage({ type: "done", error: `${e.name}: ${e.message}`, frames: [] });
  }
};
