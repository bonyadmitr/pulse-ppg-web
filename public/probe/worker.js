"use strict";

const MATRICES = {
  bt709: [1.5748, 0.1873, 0.4681, 1.8556],
  bt470bg: [1.402, 0.344136, 0.714136, 1.772],
  smpte170m: [1.402, 0.344136, 0.714136, 1.772],
};

function features(buf, layout, frame) {
  const fmt = frame.format;
  const w = frame.codedWidth;
  const h = frame.codedHeight;
  const cs = frame.colorSpace || {};
  const [kr, kgb, kgr, kb] = MATRICES[cs.matrix] || MATRICES.bt709;
  const full = cs.fullRange === true;
  let sr = 0, sg = 0, sb = 0, clipR = 0, n = 0;
  for (let y = 0; y < h; y += 4) {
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
      sr += r;
      sg += g;
      sb += b;
      if (r >= 250 / 255) clipR++;
      n++;
    }
  }
  return [sr / n, sg / n, sb / n, clipR / n];
}

function stats(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const q = (p) => +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(3);
  return { n: a.length, min: q(0), p50: q(0.5), p90: q(0.9), max: q(1) };
}

async function setTorch(track, on) {
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    await new Promise((r) => setTimeout(r, 400));
    return { applied: true, settings_torch: track.getSettings().torch ?? null };
  } catch (e) {
    return { applied: false, error: `${e.name}: ${e.message}` };
  }
}

self.onmessage = async ({ data }) => {
  const { track, seconds } = data;
  const out = { worker: {} };
  const say = (text) => self.postMessage({ type: "status", text });
  try {
    out.worker.MediaStreamTrackProcessor = typeof MediaStreamTrackProcessor !== "undefined";
    out.worker.track_kind = track.kind;
    out.worker.applyConstraints = typeof track.applyConstraints === "function";
    out.capabilities_in_worker = track.getCapabilities?.() ?? null;
    if (!out.worker.MediaStreamTrackProcessor) throw new Error("no MediaStreamTrackProcessor in worker");
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    let buf = null;
    const ts = [], copyMs = [], featMs = [], series = [];
    let torchAt = null;
    const t0 = performance.now();
    while (performance.now() - t0 < seconds * 1000) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      if (!out.frame) {
        const cs = frame.colorSpace || {};
        out.frame = {
          format: frame.format, codedWidth: frame.codedWidth, codedHeight: frame.codedHeight,
          displayWidth: frame.displayWidth, displayHeight: frame.displayHeight,
          colorSpace: { matrix: cs.matrix ?? null, primaries: cs.primaries ?? null, transfer: cs.transfer ?? null, fullRange: cs.fullRange ?? null },
          timestamp_first_us: frame.timestamp, perf_now_ms: performance.now(),
        };
      }
      const size = frame.allocationSize();
      if (!buf || buf.length < size) buf = new Uint8Array(size);
      const c0 = performance.now();
      const layout = await frame.copyTo(buf);
      const c1 = performance.now();
      const f = features(buf, layout, frame);
      const c2 = performance.now();
      ts.push(frame.timestamp);
      frame.close();
      copyMs.push(c1 - c0);
      featMs.push(c2 - c1);
      series.push([+(ts[ts.length - 1] / 1e6).toFixed(6), ...f.map((v) => +v.toFixed(5))]);
      if (!torchAt && performance.now() - t0 > 1500) {
        torchAt = ts[ts.length - 1];
        say("Включаю вспышку…");
        out.torch_on = await setTorch(track, true);
        out.torch_on.at_s = torchAt / 1e6;
        say("Держите палец неподвижно…");
      }
    }
    out.torch_off = await setTorch(track, false);
    reader.cancel();
    track.stop();
    const dt = ts.slice(1).map((t, i) => (t - ts[i]) / 1000);
    const med = stats(dt)?.p50 || 0;
    out.timing = {
      frames: ts.length,
      fps: ts.length > 1 ? +((ts.length - 1) / ((ts[ts.length - 1] - ts[0]) / 1e6)).toFixed(2) : null,
      dt_ms: stats(dt),
      gaps_over_1_5x_median: dt.filter((d) => d > 1.5 * med).length,
      copy_ms: stats(copyMs),
      features_ms: stats(featMs),
    };
    const before = series.filter((s) => s[0] * 1e6 < torchAt).map((s) => s[1]);
    const after = series.filter((s) => s[0] * 1e6 > torchAt + 500000).map((s) => s[1]);
    const mean = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(4) : null);
    out.brightness_R = { before_torch: mean(before), after_torch: mean(after) };
    out.series_columns = ["t_s", "R", "G", "B", "clipR"];
    out.series = series;
  } catch (e) {
    out.error = `${e.name}: ${e.message}`;
    try { track.stop(); } catch {}
  }
  self.postMessage(out);
};
